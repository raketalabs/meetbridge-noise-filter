# Changelog

All notable changes to this package are documented in this file.

## 0.2.3

### Fixed

- Rebuild the Web/Electron WASM core (`vendor/deepfilternet/libDF/src/wasm.rs`)
  with continuous LSNR thresholds (`-30 / 40 / 40 dB`), eliminating hard-zero
  masking below `-10 dB` (which swallowed quiet consonants and speech tails) and
  preventing `df_dec`/`erb_dec` GRU state freezes above `20 dB`/`30 dB`.
- Export `df_process_frame_in_place` and `df_free` in the WASM bindings to
  avoid per-frame JS `Float32Array` allocations and reclaim WASM state cleanly
  on destroy.
- Replace the overly aggressive linear attenuation mapping (`level * 0.8`,
  `-56 dB` at default `70`) with a perceptual `0..36 dB` curve (`~21.4 dB` at
  default `70`) so soft speech and consonants keep a natural floor.
- Make `balanced` (3 transport hops, 60 ms estimated algorithmic latency) the
  default Web/Electron latency profile, raise `maxBacklog` to at least 3, and
  add bounded adaptive transport-buffer escalation (capped at 4 hops / 70 ms)
  when explicit `low` mode encounters repeated late frames.
- Replace the stateless per-frame resampler with a stateful 24-tap
  Blackman-windowed sinc resampler and sample-aligned raw delay compensation,
  eliminating 100 Hz frame-boundary clicks on non-48 kHz devices (44.1 kHz,
  16 kHz Bluetooth HFP).
- Add aligned `filtered -> raw` raised-cosine crossfades on disable/level-zero/
  overload handoff, `[-1, 1]` clamping and `Number.isFinite` guards in both
  Worker and Worklet, a 2 ms unity opening ramp in the residual post-filter,
  exponential overload backoff with a session circuit breaker, mono destination
  configuration, and a 5-second `waitUntilPrimed()` safety timeout.
- Improve `createDeepgramVadPcmStream` with a 2nd-order Butterworth
  anti-aliasing low-pass filter before decimation, a 300 ms default hangover,
  and gradual upward noise-floor adaptation when steady ambient noise rises.

## 0.2.2

### Changed

- Add optional, default-on residual post-filter and soft pause suppression in
  the Worker, capped at 1 dB and 3 dB respectively, with time-aligned energy
  comparison, a 250 ms hold, gradual closing, and full-hop speech protection.
- Route suppression level zero through aligned raw playback and warm the core
  before re-enabling filtering, preserving the bounded audio timeline.
- Keep the direct Worklet/Worker channel, existing core/model assets, and
  published ESM/CommonJS entry points in sync without rebuilding the core.

## 0.2.1

### Fixed

- Make preflight manifest-only; download model/WASM once in the Worker and
  persist validated content-revision URLs in CacheStorage when available.
- Stage SHA-256 revisions and precompressed WASM/JS sidecars, preserving the
  model's original gzip bytes and retrying unavailable asset initialization.
- Admit complete capture hops independently of buffered results and decide
  fallback at the actual playback deadline; flush delayed output after gaps.
- Use the supported wasm-bindgen object initializer and warm the Worker
  before microphone publication. Keep inference off the render thread.
- Clean up cancelled/restarted processor graphs and destination tracks.
- Retain 48 kHz/480-sample core artifacts, bounded queues, and latency modes.

## 0.2.0

### Changed

- Upgraded the committed DeepFilterNet3 core to tract 0.23.3.
- Added bounded low, balanced, and resilient latency profiles; low is the
  default with a two-hop transport buffer and approximately 50 ms total
  algorithmic delay.
- Kept inference off the AudioWorklet render thread and retained the direct
  transferable MessageChannel, monotonic sequencing, stale-result dropping,
  time-aligned raw fallback, and full-hop crossfade continuity path.

## 0.1.0

### Added

- Initial LiveKit TrackProcessor integration for DeepFilterNet3.
- Preflight-gated assets, AudioWorklet worker graph, fixed frame pool, runtime
  bypass, overload event, and capture-option export.
