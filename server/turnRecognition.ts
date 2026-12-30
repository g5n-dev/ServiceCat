import { defaultClarification } from '../clarification.ts'
import type { RecognitionEvidence } from '../recognition.ts'
import type { Agent, Session, State } from '../shared.ts'
import type { Interruption } from '../speech.ts'
import { dialogueAct, planTurn } from './intent.ts'
import { assessSpeech } from './recognitionDecision.ts'
import { switchesTopic } from './topic.ts'

// Preview and live turns use exactly the same alternative-transcript gate.
// A comparison cannot perform knowledge retrieval or dispatch a task.
export function assessTurnRecognition(
  state: State,
  session: Session,
  agent: Agent,
  speech: Interruption,
  text: string,
  recognition: RecognitionEvidence,
) {
  return assessSpeech(text, recognition, agent.clarification ?? defaultClarification, (candidate) =>
    dialogueAct(candidate, speech) === 'normal' &&
    !agent.flowId &&
    !agent.topic?.enabled &&
    !switchesTopic(candidate)
      ? planTurn(state, agent.id, candidate, session)
      : [],
  )
}
