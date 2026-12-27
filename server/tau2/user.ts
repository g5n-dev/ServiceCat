/**
 * Compatibility re-export for the user simulator seam.
 *
 * The simulator contract, model resolution and deterministic scripted user
 * live in `simulator.ts`. This module keeps the historical import path working
 * for the runner and tests.
 */

export {
  ScriptedUser,
  LlmUserSimulator,
  createSimulator,
  resolveSimulatorModel,
  refFromModel,
  modelProtocol,
  isResponsesOnly,
  RESPONSES_ONLY_MODELS,
} from './simulator.ts'

export type {
  UserSimulator,
  SimulatorModelRef,
  SimulatorResolution,
  SimulatorProtocol,
  ScriptedReason,
  SimulatorInput,
  SimulatorResult,
} from './simulator.ts'
