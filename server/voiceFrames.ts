// Generated from voice/src/pipeline.rs by scripts/build-voice-pipeline.mjs.
export enum Frame {
  Cascade = 1,
  Direct = 2,
  CascadeWithGreeting = 3,
  Intent = 4,
  Guided = 5,
  Human = 6,
  Preview = 7,
  Eligible = 8,
  Workspace = 9,
  Context = 10,
  Confirm = 11,
  Native = 12,
  Fallback = 13,
  Take = 14,
  Interrupt = 15,
  Final = 16,
}
export enum Stage {
  Idle = 0,
  Recognize = 1,
  Direct = 2,
  CheckGreeting = 3,
  Inspect = 4,
  Consult = 5,
  Transcribe = 6,
  AwaitGreeting = 7,
  Inject = 8,
  Generate = 9,
  Workspace = 10,
  Playback = 11,
  Operator = 12,
  Taken = 13,
  Stopped = 14,
  Prepare = 15,
  Speculate = 16,
}
export enum Admission {
  Start = 1,
  Queue = 2,
  Full = 3,
}
export enum InterruptMode {
  Off = 0,
  Immediate = 1,
  Semantic = 2,
}
export enum Evidence {
  Onset = 1,
  Backchannel = 2,
  Speech = 3,
  Empty = 4,
  Pending = 5,
}
export enum Action {
  Continue = 0,
  Hold = 1,
  Interrupt = 2,
  Resume = 3,
}
