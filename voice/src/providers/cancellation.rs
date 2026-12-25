//! One signal per inference. A later lease of the same decoder must never
//! inherit the previous HTTP request's cancellation.
use super::{Result, unavailable};
use std::{
    ffi::c_void,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use whisper_rs::{FullParams, WhisperState, WhisperSysContext, WhisperSysState};

#[derive(Default)]
pub(super) struct CancelOnDrop(Arc<AtomicBool>);

impl CancelOnDrop {
    pub(super) fn signal(&self) -> Arc<AtomicBool> {
        self.0.clone()
    }
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        // The bit is the entire message. No other state is published.
        self.0.store(true, Ordering::Relaxed);
    }
}

unsafe extern "C" fn abort(data: *mut c_void) -> bool {
    // SAFETY: decode registers this callback with a live, shared AtomicBool.
    unsafe { &*data.cast::<AtomicBool>() }.load(Ordering::Relaxed)
}

unsafe extern "C" fn begin(
    _: *mut WhisperSysContext,
    _: *mut WhisperSysState,
    data: *mut c_void,
) -> bool {
    // SAFETY: the same live flag is passed to both hooks by decode.
    unsafe { !abort(data) }
}

pub(super) fn decode(
    state: &mut WhisperState,
    mut params: FullParams<'_, '_>,
    samples: &[f32],
    cancelled: &AtomicBool,
) -> Result<()> {
    // SAFETY: whisper_full_with_state is synchronous. Its callbacks observe
    // only this atomically readable flag, borrowed for the entire call. The
    // request-local copy of the parameters is consumed here, never pooled.
    let signal = std::ptr::from_ref(cancelled).cast_mut().cast();
    unsafe {
        params.set_start_encoder_callback_user_data(signal);
        params.set_start_encoder_callback(Some(begin));
        params.set_abort_callback_user_data(signal);
        params.set_abort_callback(Some(abort));
    }
    state.full(params, samples).map_err(|_| unavailable())?;
    // The encoder-begin hook can end a segment loop with a successful status.
    // Do not expose a partial transcript from a cancelled request.
    if cancelled.load(Ordering::Relaxed) {
        return Err(unavailable());
    }
    Ok(())
}
