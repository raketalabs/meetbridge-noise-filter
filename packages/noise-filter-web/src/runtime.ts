export const DEEP_FILTER_SAMPLE_RATE = 48_000
export const DEEP_FILTER_HOP_SIZE = 480

export type DeepFilterLatencyMode = 'low' | 'balanced' | 'resilient'

declare const sampleRate: number
declare const AudioWorkletProcessor: {
  new(options?: AudioWorkletNodeOptions): { readonly port: MessagePort }
}
declare function registerProcessor(
  name: string,
  processor: new(options: AudioWorkletNodeOptions) => { readonly port: MessagePort },
): void

export interface DeepFilterRuntimeOptions {
  assetBaseUrl?: string
  suppressionLevel?: number
  enabled?: boolean
  latencyMode?: DeepFilterLatencyMode
  postFilter?: boolean
  pauseSuppression?: boolean
  onEvent?: (event: DeepFilterRuntimeEvent) => void
}

export interface DeepFilterRuntimeStats {
  processedFrames: number
  lateFrames: number
  droppedFrames: number
  underruns: number
  queueDepth: number
  maxQueueDepth: number
  avgFrameTimeMs: number
  p95FrameTimeMs: number
  transportHops?: number
}

export type DeepFilterRuntimeEvent =
  | { type: 'ready' }
  | { type: 'error', error: Error }
  | { type: 'overload', avgFrameTimeMs: number, permanent?: boolean }
  | ({ type: 'stats' } & DeepFilterRuntimeStats)

interface RuntimeController {
  setEnabled(enabled: boolean): void
  setSuppressionLevel(level: number): void
  waitUntilPrimed(timeoutMs?: number): Promise<void>
  destroy(): void
}

const PROCESSOR_NAME = 'meetbridge-deepfilternet3'
const DEFAULT_ASSET_BASE_URL = '/deepfilternet/'
const DEFAULT_SUPPRESSION_LEVEL = 70
const DEFAULT_LATENCY_MODE: DeepFilterLatencyMode = 'balanced'
const LOG_PREFIX = '[MeetBridge DeepFilterNet3]'
const workletModules = new WeakMap<AudioContext, Promise<void>>()
const controllers = new WeakMap<AudioWorkletNode, RuntimeController>()

function logRuntime(level: 'info' | 'warn' | 'error', message: string, detail?: unknown) {
  const logger = console[level] || console.info
  if (typeof detail === 'undefined') logger(`${LOG_PREFIX} ${message}`)
  else logger(`${LOG_PREFIX} ${message}`, detail)
}

function clampLevel(value: number | undefined) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return DEFAULT_SUPPRESSION_LEVEL
  return Math.max(0, Math.min(100, Math.round(numeric)))
}

export function resolveDeepFilterLatencyMode(value: unknown): DeepFilterLatencyMode {
  if (value === 'low' || value === 'balanced' || value === 'resilient') return value
  return DEFAULT_LATENCY_MODE
}

export function deepFilterTransportHops(mode: DeepFilterLatencyMode) {
  if (mode === 'resilient') return 4
  if (mode === 'low') return 2
  return 3
}

function resolveAssetUrl(file: string, assetBaseUrl?: string) {
  const base = (assetBaseUrl || DEFAULT_ASSET_BASE_URL).endsWith('/')
    ? assetBaseUrl || DEFAULT_ASSET_BASE_URL
    : (assetBaseUrl || DEFAULT_ASSET_BASE_URL) + '/'

  if (/^[a-z][a-z\d+.-]*:/i.test(base)) return new URL(file, base).toString()
  if (typeof window !== 'undefined') return new URL(base + file, window.location.origin).toString()
  return base + file
}

export function getDeepFilterAssetUrls(assetBaseUrl?: string) {
  return {
    manifestUrl: resolveAssetUrl('manifest.json', assetBaseUrl),
    moduleUrl: resolveAssetUrl('deep_filter.js', assetBaseUrl),
    wasmUrl: resolveAssetUrl('deep_filter_bg.wasm', assetBaseUrl),
    // The .bin suffix prevents static servers from attaching
    // Content-Encoding:gzip and transparently inflating the model before the
    // Rust core's GzDecoder receives it.
    modelUrl: resolveAssetUrl('DeepFilterNet3_onnx.tar.gz.bin', assetBaseUrl),
  }
}

export function canUseDeepFilterRuntime() {
  return typeof window !== 'undefined'
    && typeof AudioWorkletNode !== 'undefined'
    && typeof Worker !== 'undefined'
    && typeof MessageChannel !== 'undefined'
    && typeof WebAssembly !== 'undefined'
    && typeof Blob !== 'undefined'
    && typeof URL !== 'undefined'
    && typeof URL.createObjectURL === 'function'
}

const assetManifests = new Map<string, {
  expiresAt: number
  pending: Promise<ReturnType<typeof getDeepFilterAssetUrls>>
}>()

async function resolveDeepFilterAssets(assetBaseUrl?: string) {
  const assets = getDeepFilterAssetUrls(assetBaseUrl)
  const cached = assetManifests.get(assets.manifestUrl)
  if (cached && cached.expiresAt > Date.now()) return cached.pending
  const pending = (async () => {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10_000)
    try {
      // Preflight reads only the small deployment manifest. The Worker owns
      // the single validated model/WASM download when a microphone is used.
      const response = await fetch(assets.manifestUrl, {
        cache: 'no-cache', signal: controller.signal,
      })
      if (!response.ok) throw new Error(`Deployment manifest returned HTTP ${response.status}`)
      const manifest = await response.json() as {
        available?: unknown
        files?: unknown
        revisions?: Record<string, unknown>
      }
      const files = Array.isArray(manifest.files) ? manifest.files : []
      const expectedFiles = ['deep_filter.js', 'deep_filter_bg.wasm', 'DeepFilterNet3_onnx.tar.gz.bin']
      if (manifest.available !== true || !expectedFiles.every(file => files.includes(file))) {
        throw new Error('WASM/model assets have not been staged')
      }
      const versioned = (url: string, file: string) => {
        const revision = manifest.revisions?.[file]
        return typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision)
          ? `${url}?v=${revision}` : url
      }
      return {
        ...assets,
        moduleUrl: versioned(assets.moduleUrl, expectedFiles[0]),
        wasmUrl: versioned(assets.wasmUrl, expectedFiles[1]),
        modelUrl: versioned(assets.modelUrl, expectedFiles[2]),
      }
    } finally {
      clearTimeout(timeout)
    }
  })()
  assetManifests.set(assets.manifestUrl, { expiresAt: Date.now() + 60_000, pending })
  try {
    return await pending
  } catch (error) {
    if (assetManifests.get(assets.manifestUrl)?.pending === pending) assetManifests.delete(assets.manifestUrl)
    throw error
  }
}

export async function preflightDeepFilterRuntime(assetBaseUrl?: string) {
  if (!canUseDeepFilterRuntime()) {
    logRuntime('warn', 'UNAVAILABLE: this renderer does not support AudioWorklet, Worker, or WebAssembly.')
    return false
  }
  try {
    const assets = await resolveDeepFilterAssets(assetBaseUrl)
    logRuntime('info', 'ASSETS READY: deployment manifest validated; model and WASM load when the microphone starts.', assets)
    return true
  } catch (error) {
    logRuntime('warn', 'UNAVAILABLE: asset manifest could not be prepared; using browser fallback.', error)
    return false
  }
}

function workletBootstrap() {
  class MeetBridgeDeepFilterWorklet extends AudioWorkletProcessor {
    sourceHop: number
    resampleDelaySamples = 0
    primeHops = 3
    maxPrimeHops = 4
    // The committed DF3 model has one STFT hop plus two configured lookahead
    // hops. A result returned for capture sequence N therefore represents the
    // audio from sequence N - 3.
    coreDelayHops = 3
    maxBacklog = 3
    fallbackHoldHops = 2
    crossfadeSamples: number
    dataPort: MessagePort | null = null
    enabled: boolean
    destroyed = false

    rawFrames: Float32Array[]
    rawSequences: Int32Array
    rawSlotCount = 12
    captureOffset = 0
    captureSequence = 0

    slotBuffers: Array<Float32Array | null>
    freeSlotStack: Int16Array
    freeSlotCount: number
    frameMessages: Array<Record<string, any>>
    frameTransfers: Array<ArrayBuffer[]>
    slotCount = 10
    inFlight = 0

    resultFrames: Array<Float32Array | null>
    resultSequences: Int32Array
    resultFiltered: Uint8Array
    resultQueued: Uint8Array
    resultCaptureSlots: Int16Array
    resultSlotCount = 8
    queueDepth = 0
    maxQueueDepth = 0

    playbackStarted = false
    primed = false
    playbackSequence = 0
    playbackOffset = 0
    playbackResultIndex = -1
    playbackRawIndex = -1
    playbackPrevRawIndex = -1
    playbackHasFiltered = false
    playbackModeFiltered = false

    fadeCurve: Float32Array
    transitionActive = false
    transitionToFiltered = false
    transitionOffset = 0
    transitionCorrection = 0
    fallbackHoldRemaining = 0
    lastOutput = 0

    // Bounded adaptive transport buffer escalation (strictly capped at
    // maxPrimeHops = 4 / 70 ms total) prevents sustained underrun flutter when
    // low-mode quantum alignment leaves too little headroom on a client.
    adaptWindowHops = 0
    adaptMissedHops = 0
    adaptCooldownHops = 0
    pendingBufferExpand = false
    bufferHoldActive = false
    bufferHoldStart = 0
    bufferHoldTarget = 0
    bufferExpandMessage = { type: 'latency-adapted', transportHops: 3 }

    lateFrames = 0
    droppedFrames = 0
    underruns = 0
    telemetryCountdown: number
    telemetryMessage: Record<string, any>
    primedMessage = { type: 'primed' }

    constructor(options: AudioWorkletNodeOptions) {
      super()
      const config = options.processorOptions as {
        enabled?: boolean
        latencyMode?: DeepFilterLatencyMode
      } | undefined
      const latencyMode = config?.latencyMode === 'low' || config?.latencyMode === 'resilient'
        ? config.latencyMode
        : 'balanced'
      this.primeHops = latencyMode === 'resilient' ? 4 : latencyMode === 'low' ? 2 : 3
      this.maxBacklog = Math.max(3, this.primeHops)
      this.fallbackHoldHops = latencyMode === 'resilient' ? 3 : 2
      this.rawSlotCount = 12
      this.slotCount = 10
      this.resultSlotCount = 8
      this.sourceHop = Math.max(1, Math.round(sampleRate / 100))
      // Match the symmetric 24-tap (halfTaps = 12) streaming resampler group
      // delay in the Worker when the AudioContext is not running at 48 kHz.
      this.resampleDelaySamples = this.sourceHop === 480
        ? 0
        : Math.min(this.sourceHop - 1, Math.max(0, Math.round(12 + 12 * this.sourceHop / 480)))
      this.crossfadeSamples = this.sourceHop
      this.enabled = config?.enabled !== false

      this.rawFrames = []
      for (let index = 0; index < this.rawSlotCount; index += 1) {
        this.rawFrames.push(new Float32Array(this.sourceHop))
      }
      this.rawSequences = new Int32Array(this.rawSlotCount)
      this.rawSequences.fill(-1)

      this.slotBuffers = []
      this.freeSlotStack = new Int16Array(this.slotCount)
      this.frameMessages = []
      this.frameTransfers = []
      for (let index = 0; index < this.slotCount; index += 1) {
        const buffer = new Float32Array(this.sourceHop)
        this.slotBuffers.push(buffer)
        this.freeSlotStack[index] = index
        this.frameMessages.push({
          type: 'frame',
          sequence: 0,
          captureTimestampMs: 0,
          slotId: index,
          samples: buffer,
        })
        this.frameTransfers.push([buffer.buffer])
      }
      this.freeSlotCount = this.slotCount

      this.resultFrames = []
      for (let index = 0; index < this.resultSlotCount; index += 1) this.resultFrames.push(null)
      this.resultSequences = new Int32Array(this.resultSlotCount)
      this.resultSequences.fill(-1)
      this.resultFiltered = new Uint8Array(this.resultSlotCount)
      this.resultQueued = new Uint8Array(this.resultSlotCount)
      this.resultCaptureSlots = new Int16Array(this.resultSlotCount)
      this.resultCaptureSlots.fill(-1)

      this.fadeCurve = new Float32Array(this.crossfadeSamples)
      for (let index = 0; index < this.crossfadeSamples; index += 1) {
        const position = this.crossfadeSamples === 1
          ? 1
          : index / (this.crossfadeSamples - 1)
        // A raised-cosine curve has zero slope at both ends. It avoids the
        // small envelope corner that a linear fade can make audible on speech.
        this.fadeCurve[index] = 0.5 - 0.5 * Math.cos(Math.PI * position)
      }
      this.telemetryCountdown = Math.round(sampleRate * 5)
      this.telemetryMessage = {
        type: 'telemetry',
        lateFrames: 0,
        droppedFrames: 0,
        underruns: 0,
        queueDepth: 0,
        maxQueueDepth: 0,
        transportHops: this.primeHops,
      }

      this.port.onmessage = (event: MessageEvent) => {
        const data = event.data as Record<string, any> | undefined
        if (!data) return
        if (data.type === 'connect-worker' && data.port) {
          this.dataPort = data.port as MessagePort
          this.dataPort.onmessage = message => this.handleWorkerMessage(message)
          this.dataPort.start()
          return
        }
        if (data.type === 'enabled') {
          this.enabled = data.enabled !== false
          return
        }
        if (data.type === 'worker-error' || data.type === 'bypass') {
          this.enabled = false
          return
        }
        if (data.type === 'destroy') {
          this.destroyed = true
          this.dataPort?.close()
          this.dataPort = null
        }
      }
    }

    acquireCaptureSlot() {
      if (!this.dataPort
        || this.inFlight >= this.maxBacklog
        || this.freeSlotCount <= 0) return -1
      this.freeSlotCount -= 1
      return this.freeSlotStack[this.freeSlotCount]
    }

    releaseCaptureSlot(slotId: number) {
      if (slotId < 0 || slotId >= this.slotCount || this.freeSlotCount >= this.slotCount) return
      this.freeSlotStack[this.freeSlotCount] = slotId
      this.freeSlotCount += 1
    }

    releaseResult(resultIndex: number) {
      if (resultIndex < 0 || this.resultSequences[resultIndex] < 0) return
      const slotId = this.resultCaptureSlots[resultIndex]
      this.resultFrames[resultIndex] = null
      this.resultSequences[resultIndex] = -1
      this.resultFiltered[resultIndex] = 0
      if (this.resultQueued[resultIndex] === 1 && this.queueDepth > 0) this.queueDepth -= 1
      this.resultQueued[resultIndex] = 0
      this.resultCaptureSlots[resultIndex] = -1
      this.releaseCaptureSlot(slotId)
    }

    readRawSample(offset: number) {
      const rawIndex = this.playbackRawIndex
      if (rawIndex < 0) return this.lastOutput
      if (this.resampleDelaySamples === 0) return this.rawFrames[rawIndex][offset]
      const shifted = offset - this.resampleDelaySamples
      if (shifted >= 0) return this.rawFrames[rawIndex][shifted]
      const prevRawIndex = this.playbackPrevRawIndex
      if (prevRawIndex < 0) return 0
      return this.rawFrames[prevRawIndex][this.sourceHop + shifted]
    }

    handleWorkerMessage(event: MessageEvent) {
      const data = event.data as Record<string, any> | undefined
      if (!data || data.type !== 'result' || !data.samples) return
      if (this.inFlight > 0) this.inFlight -= 1

      const sequence = Number(data.sequence)
      const slotId = Number(data.slotId)
      if (!Number.isInteger(sequence) || !Number.isInteger(slotId) || slotId < 0 || slotId >= this.slotCount) return

      const frame = data.samples as Float32Array
      this.slotBuffers[slotId] = frame
      if (frame.length !== this.sourceHop) {
        this.droppedFrames += 1
        this.releaseCaptureSlot(slotId)
        return
      }

      const playbackAlreadyStarted = this.playbackStarted
        && (sequence < this.playbackSequence
          || (!this.bufferHoldActive && sequence === this.playbackSequence && this.playbackOffset > 0))
      if (playbackAlreadyStarted) {
        this.lateFrames += 1
        this.releaseCaptureSlot(slotId)
        return
      }

      if (this.queueDepth >= this.primeHops) {
        let oldestIndex = -1
        let oldestSequence = Number.MAX_SAFE_INTEGER
        for (let index = 0; index < this.resultSlotCount; index += 1) {
          const queuedSequence = this.resultSequences[index]
          if (this.resultQueued[index] === 1 && queuedSequence < oldestSequence) {
            oldestSequence = queuedSequence
            oldestIndex = index
          }
        }
        if (oldestIndex >= 0) {
          this.droppedFrames += 1
          this.releaseResult(oldestIndex)
        }
      }

      const resultIndex = sequence % this.resultSlotCount
      if (this.resultSequences[resultIndex] >= 0) {
        this.droppedFrames += 1
        this.releaseResult(resultIndex)
      }
      this.resultFrames[resultIndex] = frame
      this.resultSequences[resultIndex] = sequence
      this.resultFiltered[resultIndex] = data.filtered === true ? 1 : 0
      this.resultQueued[resultIndex] = 1
      this.resultCaptureSlots[resultIndex] = slotId
      this.queueDepth += 1
      if (this.queueDepth > this.maxQueueDepth) this.maxQueueDepth = this.queueDepth
    }

    beginCaptureFrame() {
      const rawIndex = this.captureSequence % this.rawSlotCount
      this.rawSequences[rawIndex] = this.captureSequence
    }

    finishCaptureFrame() {
      const sequence = this.captureSequence
      // Reserve a transferable slot only after capture is complete. A result
      // that arrives during this hop can free capacity; deciding at hop start
      // unnecessarily dropped the entire 10 ms frame. Ready playback results
      // occupy their own bounded ring and must not block worker admission.
      const slotId = this.acquireCaptureSlot()
      const buffer = slotId >= 0 ? this.slotBuffers[slotId] : null
      if (slotId >= 0 && buffer && this.dataPort) {
        buffer.set(this.rawFrames[sequence % this.rawSlotCount])
        const message = this.frameMessages[slotId]
        const transfer = this.frameTransfers[slotId]
        message.sequence = sequence
        message.captureTimestampMs = sequence * this.sourceHop * 1000 / sampleRate
        message.samples = buffer
        transfer[0] = buffer.buffer as ArrayBuffer
        this.slotBuffers[slotId] = null
        this.inFlight += 1
        const backlogDepth = this.inFlight + this.queueDepth
        if (backlogDepth > this.maxQueueDepth) this.maxQueueDepth = backlogDepth
        try {
          this.dataPort.postMessage(message, transfer)
        } catch {
          this.inFlight -= 1
          this.slotBuffers[slotId] = buffer
          this.releaseCaptureSlot(slotId)
          this.droppedFrames += 1
        }
      } else {
        if (slotId >= 0) this.releaseCaptureSlot(slotId)
        this.droppedFrames += 1
      }
      this.captureOffset = 0
      this.captureSequence += 1

      if (!this.playbackStarted && this.captureSequence >= this.primeHops) {
        this.playbackStarted = true
        this.playbackSequence = 0
        this.playbackOffset = 0
      }
    }

    beginPlaybackFrame() {
      const rawSequence = this.playbackSequence - this.coreDelayHops
      this.playbackRawIndex = rawSequence >= 0 ? rawSequence % this.rawSlotCount : -1
      if (rawSequence >= 0 && this.rawSequences[this.playbackRawIndex] !== rawSequence) {
        this.playbackRawIndex = -1
        this.underruns += 1
      }
      const prevRawSequence = rawSequence - 1
      this.playbackPrevRawIndex = prevRawSequence >= 0 ? prevRawSequence % this.rawSlotCount : -1
      if (prevRawSequence >= 0 && this.rawSequences[this.playbackPrevRawIndex] !== prevRawSequence) {
        this.playbackPrevRawIndex = -1
      }

      if (this.pendingBufferExpand && this.primeHops < this.maxPrimeHops) {
        this.pendingBufferExpand = false
        this.primeHops += 1
        this.maxBacklog = Math.max(3, this.primeHops)
        this.bufferHoldActive = true
        this.bufferHoldStart = this.lastOutput
        this.bufferHoldTarget = this.playbackRawIndex >= 0 ? this.readRawSample(0) : 0
        this.playbackResultIndex = -1
        this.playbackHasFiltered = false
        this.playbackModeFiltered = false
        this.transitionActive = false
        this.transitionCorrection = 0
        this.fallbackHoldRemaining = 1
        this.bufferExpandMessage.transportHops = this.primeHops
        this.port.postMessage(this.bufferExpandMessage)
        return
      }

      const resultIndex = this.playbackSequence % this.resultSlotCount
      const hasResult = this.resultSequences[resultIndex] === this.playbackSequence
      this.playbackResultIndex = hasResult ? resultIndex : -1
      if (hasResult && this.resultQueued[resultIndex] === 1) {
        this.resultQueued[resultIndex] = 0
        if (this.queueDepth > 0) this.queueDepth -= 1
      }
      this.playbackHasFiltered = hasResult && this.resultFiltered[resultIndex] === 1
      if (this.enabled && !hasResult) this.underruns += 1

      if (this.adaptCooldownHops > 0) {
        this.adaptCooldownHops -= 1
      } else if (this.primeHops < this.maxPrimeHops) {
        this.adaptWindowHops += 1
        if (this.enabled && !hasResult) this.adaptMissedHops += 1
        if (this.adaptMissedHops >= 4) {
          this.pendingBufferExpand = true
          this.adaptWindowHops = 0
          this.adaptMissedHops = 0
          this.adaptCooldownHops = 100
        } else if (this.adaptWindowHops >= 200) {
          this.adaptWindowHops = 0
          this.adaptMissedHops = 0
        }
      }

      if (this.enabled && !this.playbackHasFiltered) {
        // A single missed hop must not create a raw/filtered/raw flutter. Stay
        // on the aligned raw timeline until consecutive filtered hops arrive,
        // then make one smooth transition back.
        this.fallbackHoldRemaining = this.fallbackHoldHops
      } else if (this.fallbackHoldRemaining > 0) {
        this.fallbackHoldRemaining -= 1
      }

      const targetFiltered = this.enabled
        && this.playbackHasFiltered
        && this.fallbackHoldRemaining === 0
      if (targetFiltered !== this.playbackModeFiltered) {
        this.transitionActive = true
        this.transitionToFiltered = targetFiltered
        this.transitionOffset = 0
        if (targetFiltered || this.playbackHasFiltered) {
          this.transitionCorrection = 0
        } else {
          const rawStart = this.readRawSample(0)
          this.transitionCorrection = this.lastOutput - rawStart
        }
      }

      // Do not expose the destination track until both the bounded transport
      // jitter and DF3's inherent STFT/lookahead delay have elapsed. From this
      // point on, every missing result has a real time-aligned raw counterpart.
      if (!this.primed && this.playbackSequence >= this.coreDelayHops) {
        this.primed = true
        this.port.postMessage(this.primedMessage)
      }
    }

    renderPlaybackSample() {
      if (this.bufferHoldActive) {
        const mix = this.fadeCurve[this.playbackOffset]
        let next = this.bufferHoldStart * (1 - mix) + this.bufferHoldTarget * mix
        if (!Number.isFinite(next)) next = 0
        else if (next > 1) next = 1
        else if (next < -1) next = -1
        this.lastOutput = next
        this.playbackOffset += 1
        if (this.playbackOffset >= this.sourceHop) {
          this.bufferHoldActive = false
          this.playbackOffset = 0
          // Intentionally keep playbackSequence unchanged so capture advances
          // one hop ahead, expanding the bounded transport budget by +10 ms.
        }
        return next
      }

      const raw = this.readRawSample(this.playbackOffset)
      const filteredFrame = this.playbackResultIndex >= 0 ? this.resultFrames[this.playbackResultIndex] : null
      const filtered = filteredFrame && this.playbackHasFiltered
        ? filteredFrame[this.playbackOffset]
        : raw

      let next = this.playbackModeFiltered && this.playbackHasFiltered ? filtered : raw
      if (this.transitionActive) {
        const mix = this.fadeCurve[this.transitionOffset]
        if (this.transitionToFiltered && this.playbackHasFiltered) {
          next = raw * (1 - mix) + filtered * mix
        } else if (!this.transitionToFiltered && this.playbackHasFiltered) {
          // Crossfade aligned clean audio back to raw when a filtered frame is
          // available (e.g. disable, level zero, or overload handoff).
          next = filtered * (1 - mix) + raw * mix
        } else {
          // Preserve the current raw waveform and decay only the boundary
          // offset when no filtered frame arrived for this hop.
          next = raw + this.transitionCorrection * (1 - mix)
        }
        this.transitionOffset += 1
        if (this.transitionOffset >= this.crossfadeSamples) {
          this.transitionActive = false
          this.playbackModeFiltered = this.transitionToFiltered
          this.transitionCorrection = 0
        }
      }

      if (!Number.isFinite(next)) next = 0
      else if (next > 1) next = 1
      else if (next < -1) next = -1

      this.lastOutput = next
      this.playbackOffset += 1
      if (this.playbackOffset >= this.sourceHop) {
        if (this.playbackResultIndex >= 0) this.releaseResult(this.playbackResultIndex)
        this.playbackResultIndex = -1
        this.playbackOffset = 0
        this.playbackSequence += 1
      }
      return next
    }

    emitTelemetryIfDue(outputLength: number) {
      this.telemetryCountdown -= outputLength
      if (this.telemetryCountdown > 0) return
      this.telemetryCountdown += Math.round(sampleRate * 5)
      const message = this.telemetryMessage
      message.lateFrames = this.lateFrames
      message.droppedFrames = this.droppedFrames
      message.underruns = this.underruns
      message.queueDepth = this.inFlight + this.queueDepth
      message.maxQueueDepth = this.maxQueueDepth
      message.transportHops = this.primeHops
      this.port.postMessage(message)
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]) {
      if (this.destroyed) return false
      const input = inputs[0]
      const output = outputs[0]
      const outputLength = output?.[0]?.length || 0
      for (let index = 0; index < outputLength; index += 1) {
        if (this.captureOffset === 0) this.beginCaptureFrame()
        let sample = 0
        if (input?.length) {
          for (let channel = 0; channel < input.length; channel += 1) sample += input[channel]?.[index] || 0
          sample /= input.length
        }
        const rawIndex = this.captureSequence % this.rawSlotCount
        this.rawFrames[rawIndex][this.captureOffset] = sample
        this.captureOffset += 1
        if (this.captureOffset >= this.sourceHop) this.finishCaptureFrame()

        // Choose the result at the first sample of its playback hop, not at
        // the last sample of the preceding hop. Worker messages may arrive
        // between render callbacks and still meet this frame's deadline.
        if (this.playbackStarted && this.playbackOffset === 0) this.beginPlaybackFrame()
        const next = this.playbackStarted ? this.renderPlaybackSample() : 0
        for (let channel = 0; channel < output.length; channel += 1) output[channel][index] = next
      }
      this.emitTelemetryIfDue(outputLength)
      return true
    }
  }
  registerProcessor('meetbridge-deepfilternet3', MeetBridgeDeepFilterWorklet)
}

function workerBootstrap() {
  const workerScope = self as typeof self & {
    __meetbridgeImport: (url: string) => Promise<Record<string, any>>
  }
  const RESAMPLE_HALF_TAPS = 12
  const RESAMPLE_TAPS = RESAMPLE_HALF_TAPS * 2
  const OVERLOAD_COOLDOWN_FRAMES = [150, 400, 1000]
  const MAX_OVERLOAD_RETRIES = OVERLOAD_COOLDOWN_FRAMES.length

  interface StreamingResampler {
    inLen: number
    outLen: number
    starts: Int32Array
    weights: Float32Array
    history: Float32Array
  }

  let state: number | null = null
  let bindings: Record<string, any> | null = null
  let dataPort: MessagePort | null = null
  let requestedEnabled = true
  let suppressionLevel = 70
  let appliedSuppressionLevel = 70
  let autoBypassed = false
  let permanentlyBypassed = false
  let autoBypassFrames = 0
  let autoBypassCooldownFrames = OVERLOAD_COOLDOWN_FRAMES[0]
  let overloadCount = 0
  let stableFilteredFrames = 0
  let recoveryWarmupFrames = 0
  let wasFiltering = false
  const modelInput = new Float32Array(480)
  let consecutiveProcessedFrames = 3
  let postFilterEnabled = true
  let pauseSuppressionEnabled = true
  let quietHoldFrames = 25
  let postFilterGain = 1
  let pauseSuppressionGain = 1
  const rawPowers = new Float64Array(4)
  const rawPowerSequences = new Float64Array(4).fill(-1)
  const qualityClosing = 1 - Math.exp(-0.01 / 0.15)
  const qualityOpening = 1 - Math.exp(-0.01 / 0.005)
  let frameCount = 0
  let frameTimeTotal = 0
  let guardFrameCount = 0
  let rollingFrameTimeMs = 0
  let overDeadlineStreak = 0
  let sustainedHighAverageFrames = 0
  let phase = 'idle'
  let lastSequence = -1
  let errorReported = false
  const processingHistogram = new Uint32Array(40)
  const resamplers = new Map<string, StreamingResampler>()

  function resetOverloadGuard() {
    guardFrameCount = 0
    rollingFrameTimeMs = 0
    overDeadlineStreak = 0
    sustainedHighAverageFrames = 0
  }

  function toAttenuation(level: number) {
    // Perceptual curve mapping 0..100 onto 0..36 dB so the default setting
    // (70 -> ~21.4 dB) strongly reduces background noise while keeping a
    // natural dry floor that prevents swallowing soft consonants and tails.
    const normalized = Math.max(0, Math.min(100, Number(level) || 0)) / 100
    return 18 * normalized + 18 * normalized * normalized
  }

  function resetOutputQuality(clearReference = false) {
    quietHoldFrames = 25
    postFilterGain = 1
    pauseSuppressionGain = 1
    if (clearReference) rawPowerSequences.fill(-1)
  }

  function resetResamplers() {
    for (const resampler of resamplers.values()) {
      resampler.history.fill(0)
    }
  }

  function rememberRawPower(input: Float32Array, sequence: number) {
    let power = 0
    for (let index = 0; index < input.length; index += 1) power += input[index] * input[index]
    const slot = sequence % 4
    rawPowers[slot] = power / input.length
    rawPowerSequences[slot] = sequence
  }

  function applyOutputQuality(output: Float32Array, sequence: number) {
    // Match the DF3 output to its input three hops earlier. Comparing it to
    // the current microphone hop would mistake speech onsets for residuals.
    const rawSequence = sequence - 3
    const rawSlot = rawSequence % 4
    if ((!postFilterEnabled && !pauseSuppressionEnabled)
      || rawSequence < 0 || rawPowerSequences[rawSlot] !== rawSequence) {
      resetOutputQuality()
      return
    }
    let power = 0
    let peak = 0
    for (let index = 0; index < output.length; index += 1) {
      const sample = output[index]
      power += sample * sample
      peak = Math.max(peak, Math.abs(sample))
    }
    const outputDb = 10 * Math.log10(Math.max(power / output.length, 1e-12))
    const peakDb = 20 * Math.log10(Math.max(peak, 1e-6))
    const rawDb = 10 * Math.log10(Math.max(rawPowers[rawSlot], 1e-12))
    const suppressionDb = rawDb - outputDb
    const quietResidual = suppressionDb >= 12 && outputDb <= -50 && peakDb <= -38
    if (!quietResidual) {
      const currentGain = postFilterGain * pauseSuppressionGain
      if (currentGain < 0.999) {
        // Ramp smoothly back to unity over 2 ms (96 samples) to avoid a
        // 1-sample gain step at speech onsets while keeping the hop intact.
        const rampSamples = Math.min(96, output.length)
        for (let index = 0; index < rampSamples; index += 1) {
          const progress = (index + 1) / rampSamples
          output[index] *= currentGain + (1 - currentGain) * progress
        }
      }
      resetOutputQuality()
      return
    }
    if (quietHoldFrames > 0) {
      quietHoldFrames -= 1
      return
    }

    // This is a bounded broadband residual post-filter, not the core's
    // spectral post-filter or a voice classifier. Never hard-mute pauses.
    const suppressedWeight = Math.max(0, Math.min(1, (suppressionDb - 12) / 12))
    const residualWeight = Math.max(0, Math.min(1, (-50 - outputDb) / 10))
    const pauseWeight = Math.max(0, Math.min(1, (-58 - outputDb) / 10))
    const postTarget = postFilterEnabled ? Math.pow(10, -suppressedWeight * residualWeight / 20) : 1
    const pauseTarget = pauseSuppressionEnabled ? Math.pow(10, -3 * pauseWeight / 20) : 1
    const previousGain = postFilterGain * pauseSuppressionGain
    postFilterGain += (postTarget - postFilterGain)
      * (postTarget > postFilterGain ? qualityOpening : qualityClosing)
    pauseSuppressionGain += (pauseTarget - pauseSuppressionGain)
      * (pauseTarget > pauseSuppressionGain ? qualityOpening : qualityClosing)
    const nextGain = postFilterGain * pauseSuppressionGain
    for (let index = 0; index < output.length; index += 1) {
      output[index] *= previousGain + (nextGain - previousGain) * (index + 1) / output.length
    }
  }

  function sinc(value: number) {
    if (Math.abs(value) < 0.00000001) return 1
    const piValue = Math.PI * value
    return Math.sin(piValue) / piValue
  }

  function getStreamingResampler(inLen: number, outLen: number): StreamingResampler {
    const key = inLen + ':' + outLen
    const existing = resamplers.get(key)
    if (existing) return existing
    const ratio = inLen / outLen
    const cutoff = Math.min(1, outLen / inLen) * 0.95
    const starts = new Int32Array(outLen)
    const weights = new Float32Array(outLen * RESAMPLE_TAPS)
    const history = new Float32Array(inLen + RESAMPLE_TAPS)
    for (let outIdx = 0; outIdx < outLen; outIdx += 1) {
      const center = RESAMPLE_HALF_TAPS + (outIdx + 0.5) * ratio - 0.5
      const left = Math.max(0, Math.min(inLen, Math.floor(center) - RESAMPLE_HALF_TAPS + 1))
      starts[outIdx] = left
      let weightSum = 0
      const offset = outIdx * RESAMPLE_TAPS
      for (let tap = 0; tap < RESAMPLE_TAPS; tap += 1) {
        const sourceIndex = left + tap
        const distance = sourceIndex - center
        const normDist = distance / RESAMPLE_HALF_TAPS
        const windowWeight = Math.abs(normDist) >= 1
          ? 0
          : 0.42 + 0.5 * Math.cos(Math.PI * normDist) + 0.08 * Math.cos(2 * Math.PI * normDist)
        const weight = cutoff * sinc(distance * cutoff) * windowWeight
        weights[offset + tap] = weight
        weightSum += weight
      }
      if (weightSum) {
        for (let tap = 0; tap < RESAMPLE_TAPS; tap += 1) weights[offset + tap] /= weightSum
      }
    }
    const resampler: StreamingResampler = { inLen, outLen, starts, weights, history }
    resamplers.set(key, resampler)
    return resampler
  }

  function resampleInto(input: Float32Array, output: Float32Array) {
    if (input.length === output.length) {
      output.set(input)
      return
    }
    // Stateful Blackman-windowed sinc resampler: keeps 2*halfTaps of seamless
    // overlap across 10 ms frame boundaries so every output sample uses the
    // full symmetric kernel without edge truncation or 100 Hz discontinuities.
    const { inLen, outLen, starts, weights, history } = getStreamingResampler(input.length, output.length)
    history.copyWithin(0, inLen, inLen + RESAMPLE_TAPS)
    history.set(input, RESAMPLE_TAPS)
    for (let outIdx = 0; outIdx < outLen; outIdx += 1) {
      const start = starts[outIdx]
      const offset = outIdx * RESAMPLE_TAPS
      let sum = 0
      for (let tap = 0; tap < RESAMPLE_TAPS; tap += 1) {
        sum += history[start + tap] * weights[offset + tap]
      }
      output[outIdx] = sum
    }
  }

  function processingP95() {
    const target = Math.max(1, Math.ceil(frameCount * 0.95))
    let cumulative = 0
    for (let index = 0; index < processingHistogram.length; index += 1) {
      cumulative += processingHistogram[index]
      if (cumulative >= target) return (index + 1) * 0.5
    }
    return processingHistogram.length * 0.5
  }

  function postWorkerStats() {
    postMessage({
      type: 'worker-stats',
      processedFrames: frameCount,
      avgFrameTimeMs: frameCount ? frameTimeTotal / frameCount : 0,
      p95FrameTimeMs: processingP95(),
    })
  }

  async function loadAssetBytes(url: string, kind: 'wasm' | 'model') {
    // Versioned URLs are immutable content identities. Never persist legacy
    // unversioned URLs, whose files can change underneath a deployment.
    const revision = new URL(url).searchParams.get('v')
    const versioned = Boolean(revision && /^[a-f0-9]{64}$/.test(revision))
    const canVerify = versioned && typeof crypto !== 'undefined' && Boolean(crypto.subtle)
    let cache: Cache | null = null
    if (canVerify && typeof caches !== 'undefined') {
      try {
        cache = await caches.open('meetbridge-deepfilternet-assets-v1')
      } catch {
        // Private browsing, storage policy and quota must not prevent calls.
      }
    }
    const valid = async (bytes: Uint8Array<ArrayBuffer>) => {
      const headerValid = kind === 'wasm'
        ? bytes[0] === 0 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d
        : bytes[0] === 0x1f && bytes[1] === 0x8b
      if (!headerValid || !canVerify) return headerValid
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
      const actual = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
      return actual === revision
    }
    if (cache) {
      try {
        const cached = await cache.match(url)
        if (cached?.ok) {
          const bytes = new Uint8Array(await cached.arrayBuffer())
          if (await valid(bytes)) return bytes
          await cache.delete(url)
        }
      } catch {
        // Retry from HTTP if reading the persistent cache fails.
      }
    }
    const response = await fetch(url, { cache: 'no-cache' })
    if (!response.ok) throw new Error('DeepFilterNet3 ' + kind + ' asset returned HTTP ' + response.status)
    const persistentResponse = cache ? response.clone() : null
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (!await valid(bytes)) {
      throw new Error('DeepFilterNet3 ' + kind + ' asset failed binary/revision verification; deploy matching manifest and assets and check Content-Encoding')
    }
    if (cache && persistentResponse) {
      try {
        await cache.put(url, persistentResponse)
        // Keep one revision per asset path so package upgrades do not retain
        // another full model indefinitely on storage-constrained devices.
        const current = new URL(url)
        for (const request of await cache.keys()) {
          const previous = new URL(request.url)
          if (previous.origin === current.origin && previous.pathname === current.pathname && request.url !== url) {
            await cache.delete(request)
          }
        }
      } catch {
        // Cache writes are an optimisation; the validated bytes remain usable.
      }
    }
    return bytes
  }

  function runCoreInference(frame: Float32Array) {
    if (typeof bindings?.df_process_frame_in_place === 'function') {
      bindings.df_process_frame_in_place(state, frame)
      return frame
    }
    const processed = bindings!.df_process_frame(state, frame) as Float32Array
    frame.set(processed)
    return frame
  }

  async function initialise(config: Record<string, any>) {
    requestedEnabled = config.enabled !== false
    postFilterEnabled = config.postFilter !== false
    pauseSuppressionEnabled = config.pauseSuppression !== false
    resetOutputQuality(true)
    resetOverloadGuard()
    overloadCount = 0
    stableFilteredFrames = 0
    permanentlyBypassed = false
    wasFiltering = false
    phase = 'loading-assets'
    const [loadedBindings, wasmBytes, model] = await Promise.all([
      workerScope.__meetbridgeImport(config.moduleUrl),
      loadAssetBytes(config.wasmUrl, 'wasm'),
      loadAssetBytes(config.modelUrl, 'model'),
    ])
    bindings = loadedBindings
    const initialiseWasm = bindings?.default || bindings?.init
    if (typeof initialiseWasm !== 'function') throw new Error('DeepFilterNet3 WASM init is unavailable')
    phase = 'initializing-wasm'
    await initialiseWasm({ module_or_path: wasmBytes })
    phase = 'creating-state'
    const configuredLevel = Number(config.suppressionLevel)
    suppressionLevel = Number.isFinite(configuredLevel)
      ? Math.max(0, Math.min(100, configuredLevel))
      : 70
    appliedSuppressionLevel = suppressionLevel > 0 ? suppressionLevel : 70
    state = bindings?.df_create(model, toAttenuation(appliedSuppressionLevel))
    if (!state) throw new Error('DeepFilterNet3 state could not initialise')
    if (bindings.df_get_frame_length(state) !== 480) {
      throw new Error('DeepFilterNet3 requires a 480-sample core hop')
    }
    phase = 'warming-model'
    // Pay cold inference and resampler setup costs before capture publication.
    // Silent warmup preserves the three-hop alignment of the fresh stream.
    for (let index = 0; index < 3; index += 1) {
      modelInput.fill(0)
      runCoreInference(modelInput)
    }
    const sourceHop = Math.round(Number(config.sampleRate) / 100)
    if (Number.isFinite(sourceHop) && sourceHop > 0 && sourceHop !== 480) {
      getStreamingResampler(sourceHop, 480)
      getStreamingResampler(480, sourceHop)
    }
    phase = 'ready'
    postMessage({ type: 'ready', modelBytes: model.byteLength })
  }

  function returnRawFrame(data: Record<string, any>, input: Float32Array) {
    dataPort?.postMessage({
      type: 'result',
      sequence: data.sequence,
      captureTimestampMs: data.captureTimestampMs,
      slotId: data.slotId,
      samples: input,
      filtered: false,
    }, [input.buffer])
  }

  function handleFrame(data: Record<string, any>) {
    if (data.type !== 'frame' || !data.samples || !dataPort) return
    const input = data.samples as Float32Array
    try {
      const sequence = Number(data.sequence)
      if (!Number.isInteger(sequence) || sequence <= lastSequence) {
        returnRawFrame(data, input)
        return
      }
      if (sequence !== lastSequence + 1) {
        consecutiveProcessedFrames = 0
        wasFiltering = false
        resetOutputQuality(true)
        resetResamplers()
      }
      lastSequence = sequence

      if (autoBypassed && !permanentlyBypassed) {
        autoBypassFrames += 1
        if (autoBypassFrames >= autoBypassCooldownFrames) {
          autoBypassed = false
          autoBypassFrames = 0
          recoveryWarmupFrames = 20
          resetOverloadGuard()
          resetResamplers()
          postMessage({ type: 'recovering' })
        }
      }

      const filteringRequested = requestedEnabled && suppressionLevel > 0
        && !autoBypassed && !permanentlyBypassed && Boolean(bindings) && Boolean(state)
      // On disable or level zero, finish one final aligned hop using the last
      // positive attenuation limit so the worklet can crossfade clean -> raw
      // instead of stepping directly onto the dry waveform.
      const finishFilteredHop = wasFiltering && !filteringRequested
        && !autoBypassed && !permanentlyBypassed && Boolean(bindings) && Boolean(state)

      if ((!filteringRequested && !finishFilteredHop) || !bindings || !state) {
        consecutiveProcessedFrames = 0
        wasFiltering = false
        resetOutputQuality(true)
        resetResamplers()
        returnRawFrame(data, input)
        return
      }

      phase = 'processing-frame'
      const startedAt = performance.now()
      if (suppressionLevel > 0 && suppressionLevel !== appliedSuppressionLevel) {
        bindings.df_set_atten_lim(state, toAttenuation(suppressionLevel))
        appliedSuppressionLevel = suppressionLevel
      }
      if (input.length === 480) modelInput.set(input)
      else resampleInto(input, modelInput)
      rememberRawPower(modelInput, sequence)
      runCoreInference(modelInput)

      let validOutput = true
      for (let index = 0; index < 480; index += 1) {
        const sample = modelInput[index]
        if (!Number.isFinite(sample)) {
          validOutput = false
          break
        }
        if (sample > 1) modelInput[index] = 1
        else if (sample < -1) modelInput[index] = -1
      }

      const frameTimeMs = performance.now() - startedAt
      frameCount += 1
      frameTimeTotal += frameTimeMs
      const histogramIndex = Math.max(0, Math.min(processingHistogram.length - 1, Math.floor(frameTimeMs * 2)))
      processingHistogram[histogramIndex] += 1
      guardFrameCount += 1
      rollingFrameTimeMs = guardFrameCount === 1
        ? frameTimeMs
        : rollingFrameTimeMs * 0.95 + frameTimeMs * 0.05
      overDeadlineStreak = frameTimeMs > 9.5 ? overDeadlineStreak + 1 : 0
      sustainedHighAverageFrames = guardFrameCount > 60 && rollingFrameTimeMs > 8
        ? sustainedHighAverageFrames + 1
        : 0
      const avgFrameTimeMs = frameTimeTotal / frameCount
      const sustainedOverload = guardFrameCount > 30
        && (overDeadlineStreak >= 8 || (guardFrameCount > 100 && sustainedHighAverageFrames >= 50))
      if (sustainedOverload) {
        stableFilteredFrames = 0
        overloadCount += 1
        autoBypassed = true
        autoBypassFrames = 0
        resetOutputQuality(true)
        if (overloadCount > MAX_OVERLOAD_RETRIES) {
          permanentlyBypassed = true
          postMessage({
            type: 'overload',
            avgFrameTimeMs,
            rollingFrameTimeMs,
            overDeadlineStreak,
            permanent: true,
          })
        } else {
          autoBypassCooldownFrames = OVERLOAD_COOLDOWN_FRAMES[overloadCount - 1]
          postMessage({
            type: 'overload',
            avgFrameTimeMs,
            rollingFrameTimeMs,
            overDeadlineStreak,
            permanent: false,
          })
        }
      }

      if (!validOutput) {
        consecutiveProcessedFrames = 0
        wasFiltering = false
        resetOutputQuality(true)
        resetResamplers()
        phase = 'ready'
        returnRawFrame(data, input)
        return
      }

      consecutiveProcessedFrames = Math.min(4, consecutiveProcessedFrames + 1)
      // DF3 retains three hops of delayed audio. After a dropped capture or
      // bypass, those outputs belong to the previous timeline; keep aligned
      // raw playback until three fresh consecutive inputs flush that delay.
      const readyFiltered = consecutiveProcessedFrames > 3 && recoveryWarmupFrames <= 0
      let filtered = (filteringRequested || finishFilteredHop) && readyFiltered
      if (sustainedOverload && wasFiltering && readyFiltered) {
        // Deliver this final clean frame so the worklet can crossfade to raw.
        filtered = true
      } else if (sustainedOverload) {
        filtered = false
      }
      if (recoveryWarmupFrames > 0) {
        recoveryWarmupFrames -= 1
        filtered = false
        if (recoveryWarmupFrames === 0) postMessage({ type: 'recovered' })
      }
      if (filtered && filteringRequested && !sustainedOverload) {
        applyOutputQuality(modelInput, sequence)
      } else {
        resetOutputQuality()
      }
      if (input.length === 480) {
        input.set(modelInput)
      } else {
        resampleInto(modelInput, input)
        for (let index = 0; index < input.length; index += 1) {
          const sample = input[index]
          if (!Number.isFinite(sample)) input[index] = 0
          else if (sample > 1) input[index] = 1
          else if (sample < -1) input[index] = -1
        }
      }

      wasFiltering = filtered && filteringRequested && !sustainedOverload
      if (wasFiltering && frameTimeMs <= 8) {
        stableFilteredFrames += 1
        if (stableFilteredFrames >= 3000) {
          overloadCount = 0
          stableFilteredFrames = 0
        }
      }

      const shouldPostStats = frameCount % 500 === 0
      phase = 'ready'
      dataPort.postMessage({
        type: 'result',
        sequence,
        captureTimestampMs: data.captureTimestampMs,
        slotId: data.slotId,
        samples: input,
        filtered,
      }, [input.buffer])
      if (shouldPostStats) {
        // Audio delivery has priority over telemetry. A telemetry failure must
        // never re-enter the audio fallback path after the buffer was moved.
        try {
          postWorkerStats()
        } catch {
          // The next rate-limited window will retry.
        }
      }
    } catch (error) {
      returnRawFrame(data, input)
      const message = error instanceof Error ? error.message : String(error)
      const stack = error instanceof Error ? error.stack : undefined
      requestedEnabled = false
      consecutiveProcessedFrames = 0
      wasFiltering = false
      resetOutputQuality(true)
      resetResamplers()
      if (!errorReported) {
        errorReported = true
        postMessage({ type: 'error', message, phase, stack })
      }
    }
  }

  self.onmessage = async (event: MessageEvent) => {
    const data = event.data as Record<string, any>
    try {
      if (data.type === 'connect-worklet' && data.port) {
        dataPort = data.port as MessagePort
        dataPort.onmessage = message => handleFrame(message.data as Record<string, any>)
        dataPort.start()
        return
      }
      if (data.type === 'init') {
        await initialise(data)
        return
      }
      if (data.type === 'enabled') {
        const nextEnabled = data.enabled !== false
        resetOutputQuality(true)
        if (nextEnabled && !requestedEnabled) {
          recoveryWarmupFrames = 20
          autoBypassed = false
          permanentlyBypassed = false
          overloadCount = 0
          stableFilteredFrames = 0
          resetOverloadGuard()
          resetResamplers()
          errorReported = false
        }
        requestedEnabled = nextEnabled
        if (!nextEnabled) {
          autoBypassed = false
          permanentlyBypassed = false
          recoveryWarmupFrames = 0
        }
        return
      }
      if (data.type === 'suppression-level') {
        const nextLevel = Math.max(0, Math.min(100, Number(data.level) || 0))
        if (nextLevel === suppressionLevel) return
        resetOutputQuality(true)
        if (nextLevel > 0 && suppressionLevel === 0) {
          // A zero attenuation limit routes through the aligned bypass path;
          // warm the model before resuming filtered playback.
          recoveryWarmupFrames = 20
          resetOverloadGuard()
          resetResamplers()
        }
        suppressionLevel = nextLevel
        if (nextLevel === 0) {
          autoBypassed = false
          autoBypassFrames = 0
          recoveryWarmupFrames = 0
        } else if (bindings && state) {
          bindings.df_set_atten_lim(state, toAttenuation(nextLevel))
          appliedSuppressionLevel = nextLevel
        }
        return
      }
      if (data.type === 'destroy') {
        dataPort?.close()
        dataPort = null
        if (bindings && state) {
          try {
            bindings.df_free?.(state)
          } catch {
            // Worker termination still reclaims WASM linear memory.
          }
          state = null
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const stack = error instanceof Error ? error.stack : undefined
      postMessage({ type: 'error', message, phase, stack })
    }
  }
}

function sourceFromBootstrap(bootstrap: Function) {
  const text = bootstrap.toString()
  return '(' + text + ')()'
}

async function installWorkletModule(audioContext: AudioContext) {
  let pending = workletModules.get(audioContext)
  if (!pending) {
    const source = sourceFromBootstrap(workletBootstrap)
    const blobUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
    pending = audioContext.audioWorklet.addModule(blobUrl)
      .catch(error => {
        workletModules.delete(audioContext)
        throw error
      })
      .finally(() => URL.revokeObjectURL(blobUrl))
    workletModules.set(audioContext, pending)
  }
  await pending
}

export async function createDeepFilterRuntimeNode(
  audioContext: AudioContext,
  options: DeepFilterRuntimeOptions = {},
) {
  if (!canUseDeepFilterRuntime()) throw new Error('AudioWorklet or WebAssembly is unavailable')
  const assets = await resolveDeepFilterAssets(options.assetBaseUrl)
  await installWorkletModule(audioContext)
  const latencyMode = resolveDeepFilterLatencyMode(options.latencyMode)
  let requestedEnabled = options.enabled !== false
  let suppressionLevel = clampLevel(options.suppressionLevel)
  const node = new AudioWorkletNode(audioContext, PROCESSOR_NAME, {
    channelCount: 1,
    channelCountMode: 'explicit',
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    processorOptions: {
      enabled: requestedEnabled && suppressionLevel > 0,
      latencyMode,
    },
  })
  // Keep the import expression inside generated worker source. If it appears
  // as renderer syntax, Vite rewrites it to __vite__injectQuery, which does
  // not exist when the serialized bootstrap executes in its Blob Worker.
  const workerSource = 'self.__meetbridgeImport = (url) => import(url);\n'
    + sourceFromBootstrap(workerBootstrap)
  const workerUrl = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }))
  const worker = new Worker(workerUrl, { type: 'module', name: PROCESSOR_NAME })
  const audioChannel = new MessageChannel()
  node.port.postMessage({ type: 'connect-worker', port: audioChannel.port1 }, [audioChannel.port1])
  worker.postMessage({ type: 'connect-worklet', port: audioChannel.port2 }, [audioChannel.port2])
  logRuntime('info', 'INITIALISING: worker is loading the model for microphone processing.', {
    sampleRate: audioContext.sampleRate,
    assetBaseUrl: options.assetBaseUrl || DEFAULT_ASSET_BASE_URL,
    latencyMode,
    transportHops: deepFilterTransportHops(latencyMode),
  })
  let destroyed = false
  let resolveReady: (() => void) | null = null
  let rejectReady: ((error: Error) => void) | null = null
  let resolvePrimed: (() => void) | null = null
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const primed = new Promise<void>(resolve => {
    resolvePrimed = resolve
  })
  const telemetry: DeepFilterRuntimeStats = {
    processedFrames: 0,
    lateFrames: 0,
    droppedFrames: 0,
    underruns: 0,
    queueDepth: 0,
    maxQueueDepth: 0,
    avgFrameTimeMs: 0,
    p95FrameTimeMs: 0,
    transportHops: deepFilterTransportHops(latencyMode),
  }
  let lastTelemetryLogAt = 0
  let lastLoggedLateFrames = 0
  let lastLoggedDroppedFrames = 0
  let lastLoggedUnderruns = 0
  const emit = (event: DeepFilterRuntimeEvent) => {
    if (!destroyed) options.onEvent?.(event)
  }
  const publishTelemetry = () => {
    emit({ type: 'stats', ...telemetry })
    const now = performance.now()
    if (now - lastTelemetryLogAt < 5000 || telemetry.processedFrames < 100) return
    const hasNewFallback = telemetry.lateFrames > lastLoggedLateFrames
      || telemetry.droppedFrames > lastLoggedDroppedFrames
      || telemetry.underruns > lastLoggedUnderruns
    const detail = { ...telemetry }
    if (hasNewFallback) {
      logRuntime('warn', 'AUDIO FALLBACK: late or missing frames used time-aligned raw audio.', detail)
    } else {
      logRuntime('info', 'AUDIO STABLE', detail)
    }
    lastTelemetryLogAt = now
    lastLoggedLateFrames = telemetry.lateFrames
    lastLoggedDroppedFrames = telemetry.droppedFrames
    lastLoggedUnderruns = telemetry.underruns
  }
  const fail = (error: Error) => {
    node.port.postMessage({ type: 'worker-error' })
    rejectReady?.(error)
    rejectReady = null
    logRuntime('error', 'ERROR: worker initialisation or processing failed; audio is bypassed.', error)
    emit({ type: 'error', error })
  }

  worker.onmessage = event => {
    const data = event.data as Record<string, any>
    if (data.type === 'ready') {
      resolveReady?.()
      resolveReady = null
      rejectReady = null
      logRuntime('info', 'ACTIVE: DeepFilterNet3 worker is ready and filtering local microphone audio.', {
        sampleRate: audioContext.sampleRate,
        modelBytes: Number(data.modelBytes || 0),
      })
      emit({ type: 'ready' })
      return
    }
    if (data.type === 'worker-stats') {
      telemetry.processedFrames = Number(data.processedFrames || 0)
      telemetry.avgFrameTimeMs = Number(data.avgFrameTimeMs || 0)
      telemetry.p95FrameTimeMs = Number(data.p95FrameTimeMs || 0)
      // The worklet's five-second report publishes a single combined snapshot;
      // worker timing updates must not log against stale fallback counters.
      return
    }
    if (data.type === 'overload') {
      const permanent = data.permanent === true
      logRuntime('warn', permanent
        ? 'OVERLOAD: repeated processing overloads latched delayed raw bypass for this session; re-enable to retry.'
        : 'OVERLOAD: sustained processing load exceeded the real-time budget; using delayed raw audio during cooldown.', {
        avgFrameTimeMs: Number(data.avgFrameTimeMs || 0),
        rollingFrameTimeMs: Number(data.rollingFrameTimeMs || 0),
        overDeadlineStreak: Number(data.overDeadlineStreak || 0),
        permanent,
      })
      emit({
        type: 'overload',
        avgFrameTimeMs: Number(data.avgFrameTimeMs || 0),
        permanent,
      })
      return
    }
    if (data.type === 'recovering') {
      logRuntime('info', 'RECOVERY: worker cooldown completed; warming model state on delayed raw audio.')
      return
    }
    if (data.type === 'recovered') {
      logRuntime('info', 'RECOVERED: filtered output resumed with a short crossfade.')
      return
    }
    if (data.type === 'error') {
      const error = new Error(`[${String(data.phase || 'worker')}] ${String(data.message || 'DeepFilterNet3 worker failed')}`)
      if (data.stack) error.stack = `${error.stack}\nWorker: ${String(data.stack)}`
      fail(error)
    }
  }
  worker.onerror = event => fail(new Error(event.message || 'DeepFilterNet3 worker failed'))
  node.port.onmessage = event => {
    const data = event.data as Record<string, any>
    if (data.type === 'primed') {
      resolvePrimed?.()
      resolvePrimed = null
      return
    }
    if (data.type === 'latency-adapted') {
      const nextHops = Number(data.transportHops || telemetry.transportHops || 3)
      telemetry.transportHops = nextHops
      logRuntime('info', 'ADAPTIVE BUFFER: expanded bounded transport buffer after repeated late frames.', {
        transportHops: nextHops,
        algorithmicLatencyMs: (nextHops + 3) * 10,
      })
      emit({ type: 'stats', ...telemetry })
      return
    }
    if (data.type === 'telemetry') {
      telemetry.lateFrames = Number(data.lateFrames || 0)
      telemetry.droppedFrames = Number(data.droppedFrames || 0)
      telemetry.underruns = Number(data.underruns || 0)
      telemetry.queueDepth = Number(data.queueDepth || 0)
      telemetry.maxQueueDepth = Number(data.maxQueueDepth || 0)
      if (Number.isFinite(Number(data.transportHops))) {
        telemetry.transportHops = Number(data.transportHops)
      }
      publishTelemetry()
    }
  }

  const readyTimeout = setTimeout(() => {
    fail(new Error('DeepFilterNet3 worker initialisation timed out after 60 seconds'))
  }, 60_000)
  worker.postMessage({
    type: 'init',
    ...assets,
    sampleRate: audioContext.sampleRate,
    enabled: requestedEnabled,
    suppressionLevel,
    postFilter: options.postFilter !== false,
    pauseSuppression: options.pauseSuppression !== false,
  })
  try {
    await ready
  } catch (error) {
    node.port.postMessage({ type: 'destroy' })
    node.port.onmessage = null
    node.port.close()
    worker.terminate()
    node.disconnect()
    URL.revokeObjectURL(workerUrl)
    throw error
  } finally {
    clearTimeout(readyTimeout)
  }

  controllers.set(node, {
    setEnabled(enabled) {
      requestedEnabled = enabled
      node.port.postMessage({ type: 'enabled', enabled: requestedEnabled && suppressionLevel > 0 })
      worker.postMessage({ type: 'enabled', enabled })
    },
    setSuppressionLevel(level) {
      suppressionLevel = clampLevel(level)
      node.port.postMessage({ type: 'enabled', enabled: requestedEnabled && suppressionLevel > 0 })
      worker.postMessage({ type: 'suppression-level', level: suppressionLevel })
    },
    waitUntilPrimed(timeoutMs = 5000) {
      if (!timeoutMs || timeoutMs <= 0) return primed
      return new Promise<void>(resolve => {
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          logRuntime('warn', 'PRIME TIMEOUT: audio context did not start rendering in time; exposing processed track before priming completed.', {
            timeoutMs,
            audioContextState: audioContext.state,
          })
          resolve()
        }, timeoutMs)
        void primed.then(() => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        })
      })
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      controllers.delete(node)
      resolvePrimed?.()
      resolvePrimed = null
      node.port.postMessage({ type: 'destroy' })
      worker.postMessage({ type: 'destroy' })
      node.port.onmessage = null
      node.disconnect()
      worker.terminate()
      URL.revokeObjectURL(workerUrl)
    },
  })
  return node
}

export function controlDeepFilterRuntimeNode(node: AudioWorkletNode) {
  return controllers.get(node) || null
}
