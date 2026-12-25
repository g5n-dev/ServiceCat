#![cfg_attr(target_arch = "wasm32", no_std)]
//! Per-utterance control frames. Audio, model results and tool values remain
//! with the host processors. A stage is a value, never a cross-call handle.

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    core::arch::wasm32::unreachable()
}

// The numeric wire format is closed. Invalid input is never transmuted into
// an enum, and an unrecognised transition cannot authorize an output.
macro_rules! wire {
    ($name:ident { $($field:ident = $value:literal),+ $(,)? }) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        #[repr(u32)]
        pub enum $name { $($field = $value),+ }
        impl TryFrom<u32> for $name {
            type Error = ();
            fn try_from(n: u32) -> Result<Self, Self::Error> {
                match n { $($value => Ok(Self::$field),)+ _ => Err(()) }
            }
        }
    }
}

wire!(Frame {
    Cascade = 1, Direct = 2, Parallel = 3, Intent = 4, Guided = 5, Human = 6,
    Preview = 7, Eligible = 8, Workspace = 9, Context = 10, Confirm = 11,
    Native = 12, Fallback = 13, Take = 14, Interrupt = 15, Final = 16,
});
wire!(Stage {
    Idle = 0, Recognize = 1, Direct = 2, Race = 3, Inspect = 4, Consult = 5, Transcribe = 6,
    Wait = 7, Inject = 8, Generate = 9, Workspace = 10, Playback = 11, Operator = 12,
    Taken = 13, Stopped = 14, Prepare = 15, Speculate = 16,
});

/// Stage order follows evidence, not wall time. A provisional reply may be
/// generated while an input is incomplete, but cannot acquire playback.
pub fn advance(stage: Stage, frame: Frame) -> Stage {
    use Frame as F;
    use Stage as S;
    match (stage, frame) {
        (_, F::Interrupt) | (S::Stopped, _) => S::Stopped,
        (S::Idle, F::Cascade) => S::Recognize,
        (S::Idle, F::Human) => S::Transcribe,
        (S::Idle, F::Direct) => S::Direct,
        (S::Idle, F::Parallel) => S::Race,
        (S::Idle, F::Intent) => S::Inspect,
        (S::Idle, F::Guided) => S::Consult,
        (S::Recognize, F::Preview) => S::Recognize,
        (S::Recognize, F::Final) => S::Workspace,
        (S::Transcribe, F::Final) => S::Operator,
        (S::Race, F::Eligible) => S::Wait,
        (S::Race | S::Wait | S::Inspect | S::Consult, F::Workspace) => S::Workspace,
        (S::Inspect | S::Consult, F::Eligible) => S::Generate,
        (S::Consult, F::Preview) => S::Prepare,
        (S::Prepare, F::Confirm) => S::Speculate,
        (S::Consult | S::Prepare, F::Context) => S::Inject,
        (S::Speculate, F::Context) | (S::Inject, F::Confirm) => S::Generate,
        (S::Prepare | S::Speculate | S::Inject | S::Generate, F::Fallback) => S::Workspace,
        (S::Wait | S::Direct | S::Generate, F::Native) => S::Playback,
        (S::Workspace | S::Playback | S::Operator, F::Take) => S::Taken,
        _ => S::Stopped,
    }
}

/// The same processor controls speculative ASR and realtime cut-through.
/// Parallel audio never bypasses the selection barrier.
pub fn accepts_preview(stage: Stage) -> bool {
    matches!(stage, Stage::Recognize | Stage::Consult)
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn step(state: u32, frame: u32) -> u32 {
    (match (state.try_into(), frame.try_into()) {
        (Ok(s), Ok(f)) => advance(s, f),
        _ => Stage::Stopped,
    }) as u32
}

#[cfg(test)]
mod tests {
    use super::{Frame as F, Stage as S, advance};
    fn run(path: &[F]) -> S {
        path.iter().copied().fold(S::Idle, advance)
    }
    #[test]
    fn delivery_requires_one_authority() {
        for path in [
            &[F::Cascade, F::Preview, F::Final][..],
            &[F::Direct, F::Native],
            &[F::Intent, F::Workspace],
            &[F::Human, F::Final],
            &[F::Parallel, F::Eligible, F::Native],
            &[F::Parallel, F::Eligible, F::Workspace],
            &[F::Guided, F::Context, F::Confirm, F::Native],
            &[F::Guided, F::Preview, F::Confirm, F::Context, F::Native],
            &[F::Guided, F::Preview, F::Context, F::Confirm, F::Native],
            &[F::Guided, F::Preview, F::Confirm, F::Fallback],
        ] {
            assert_eq!(advance(run(path), F::Take), S::Taken);
            assert_eq!(advance(S::Taken, F::Take), S::Stopped);
            for cut in 0..=path.len() {
                let stopped = advance(run(&path[..cut]), F::Interrupt);
                assert_eq!(
                    path[cut..].iter().copied().fold(stopped, advance),
                    S::Stopped
                );
            }
        }
    }
    #[test]
    fn no_implicit_tool_or_audio_route() {
        for path in [
            &[F::Direct, F::Workspace][..],
            &[F::Parallel, F::Native],
            &[F::Guided, F::Preview, F::Confirm, F::Native],
            &[F::Guided, F::Context, F::Native],
            &[F::Human, F::Workspace],
            &[F::Intent, F::Native],
        ] {
            assert_eq!(run(path), S::Stopped);
        }
    }
}
