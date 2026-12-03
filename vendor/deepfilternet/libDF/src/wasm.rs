use std::boxed::Box;

use tract_core::ndarray::prelude::*;
use wasm_bindgen::prelude::*;

use crate::tract::*;

#[wasm_bindgen]
pub struct DFState {
    m: crate::tract::DfTract,
    output: Array2<f32>,
}

#[wasm_bindgen]
impl DFState {
    fn new(model_bytes: &[u8], channels: usize, atten_lim: f32) -> Self {
        // Keep ERB and DF decoders active across the model's entire [-15, 35] dB
        // LSNR range. Upstream defaults (-10 / 30 / 20) hard-zero frames below
        // -10 dB (swallowing quiet syllables/consonants) and toggle df_dec at
        // 20 dB (freezing its recurrent GRU state mid-speech).
        let r_params = RuntimeParams::default_with_ch(channels)
            .with_atten_lim(atten_lim)
            .with_thresholds(-30.0f32, 40.0f32, 40.0f32);
        let df_params = DfParams::from_bytes(model_bytes).expect("Could not load model from path");
        let m =
            DfTract::new(df_params, &r_params).expect("Could not initialize DeepFilter runtime.");
        let output = Array2::zeros((1, m.hop_size));
        DFState { m, output }
    }
    fn boxed(self) -> Box<DFState> {
        Box::new(self)
    }
}

/// Create a DeepFilterNet Model
///
/// Args:
///     - path: File path to a DeepFilterNet tar.gz onnx model
///     - atten_lim: Attenuation limit in dB.
///
/// Returns:
///     - DF state doing the full processing: stft, DNN noise reduction, istft.
#[wasm_bindgen]
pub unsafe fn df_create(
    model_bytes: &[u8],
    // channels: usize,
    atten_lim: f32,
) -> *mut DFState {
    let df = DFState::new(model_bytes, 1, atten_lim);
    Box::into_raw(df.boxed())
}

/// Free a DeepFilterNet Model created via `df_create`.
#[wasm_bindgen]
pub unsafe fn df_free(st: *mut DFState) {
    if !st.is_null() {
        let _ = Box::from_raw(st);
    }
}

/// Get DeepFilterNet frame size in samples.
#[wasm_bindgen]
pub unsafe fn df_get_frame_length(st: *mut DFState) -> usize {
    let state = st.as_mut().expect("Invalid pointer");
    state.m.hop_size
}

/// Set DeepFilterNet attenuation limit.
///
/// Args:
///     - lim_db: New attenuation limit in dB.
#[wasm_bindgen]
pub unsafe fn df_set_atten_lim(st: *mut DFState, lim_db: f32) {
    let state = st.as_mut().expect("Invalid pointer");
    state.m.set_atten_lim(lim_db)
}

/// Set DeepFilterNet post filter beta. A beta of 0 disables the post filter.
///
/// Args:
///     - beta: Post filter attenuation. Suitable range between 0.05 and 0;
#[wasm_bindgen]
pub unsafe fn df_set_post_filter_beta(st: *mut DFState, beta: f32) {
    let state = st.as_mut().expect("Invalid pointer");
    state.m.set_pf_beta(beta)
}

/// Processes a chunk of samples in-place without allocating a new JS Float32Array.
///
/// Args:
///     - st: Created via df_create()
///     - frame: Input/output buffer of length df_get_frame_length()
///
/// Returns:
///     - Local SNR of the current frame.
#[wasm_bindgen]
pub unsafe fn df_process_frame_in_place(st: *mut DFState, frame: &mut [f32]) -> f32 {
    let state = st.as_mut().expect("Invalid pointer");
    let hop_size = state.m.hop_size;
    let input = ArrayView2::from_shape((1, hop_size), frame).unwrap();
    let lsnr = state
        .m
        .process(input, state.output.view_mut())
        .expect("Failed to process DF frame");
    frame.copy_from_slice(state.output.as_slice().unwrap());
    lsnr
}

/// Processes a chunk of samples.
///
/// Args:
///     - df_state: Created via df_create()
///     - input: Input buffer of length df_get_frame_length()
///     - output: Output buffer of length df_get_frame_length()
///
/// Returns:
///     - Local SNR of the current frame.
#[wasm_bindgen]
pub unsafe fn df_process_frame(st: *mut DFState, input: &[f32]) -> js_sys::Float32Array {
    let state = st.as_mut().expect("Invalid pointer");
    let input = ArrayView2::from_shape((1, state.m.hop_size), input).unwrap();
    let _lsnr = state
        .m
        .process(input, state.output.view_mut())
        .expect("Failed to process DF frame");
    js_sys::Float32Array::from(state.output.as_slice().unwrap())
}
