import sessionSignals from './locales/sessionSignals'
import voiceOrchestration from './locales/voiceOrchestration'
import planning from './locales/planning'
import callSignals from './locales/callSignals'
import sessionBrief from './locales/sessionBrief'
import frequency from './locales/frequency'
import turnOps from './locales/turnOps'
import trajectoryReview from './locales/trajectoryReview'
import taskReview from './locales/taskReview'
import ttsReview from './locales/ttsReview'
import ttsPlayer from './locales/ttsPlayer'
import training from './locales/training'
import trainingFields from './locales/trainingFields'
import receiptReview from './locales/receiptReview'
import approvalDag from './locales/approvalDag'
import deskMonitor from './locales/deskMonitor'
import dashboard from './locales/dashboard'
import directory from './locales/directory'
import workspaceHistory from './locales/workspaceHistory'
import systemApm from './locales/systemApm'
import observability from './locales/observability'
import abResults from './locales/abResults'
import strategyGuide from './locales/strategyGuide'
import evidenceOntology from './locales/evidenceOntology'
import knowledgeDifferences from './locales/knowledgeDifferences'
import apm from './locales/apm'
import copilot from './locales/copilot'
import release from './locales/release'
import delivery from './locales/delivery'
import alignment from './locales/alignment'
import topic from './locales/topic'
import stars from './locales/stars'
import replyLabels from './locales/replyLabels'
import replyChecks from './locales/replyChecks'
import evidenceRules from './locales/evidenceRules'
import evidence from './locales/evidence'
import evidenceImport from './locales/evidenceImport'
import exploration from './locales/exploration'
import race from './locales/race'
import leaderboard from './locales/leaderboard'
import sandbox from './locales/sandbox'
import connections from './locales/connections'
import binding from './locales/binding'
import connectors from './locales/connectors'
import quickModel from './locales/quickModel'
import annotations from './locales/annotations'
import { playEnglish } from './locales/challenge-play'
import { compareAssignEnglish } from './locales/compare-assign'
import challenges from './locales/challenges'
import sessionPicker from './locales/sessionPicker'
import sessionCompare from './locales/sessionCompare'
import automation from './locales/automation'
import experiments from './locales/experiments'
import badcases from './locales/badcases'
import prompts from './locales/prompts'
import comparison from './locales/comparison'
import quality from './locales/quality'
import admin from './locales/admin'
import discovery from './locales/discovery'
import studio from './locales/studio'
import support from './locales/support'
import common from './locales/common'
import clarification from './locales/clarification'
import ragLabels from './locales/ragLabels'
import agentAssistance from './locales/agentAssistance'

// Localize only interface copy. Customer text, prompts, uploaded files and
// knowledge content are never submitted to a translator or rewritten.
const english: Record<string, string> = {
  ...voiceOrchestration,
  ...planning,
  ...sessionSignals,
  ...callSignals,
  ...admin,
  ...studio,
  ...support,
  ...common,
  ...clarification,
  ...agentAssistance,
  ...ragLabels,
  ...badcases,
  ...prompts,
  ...comparison,
  ...quality,
  ...automation,
  ...experiments,
  ...sessionPicker,
  ...sessionCompare,
  ...challenges,
  ...playEnglish,
  ...compareAssignEnglish,
  ...annotations,
  ...quickModel,
  ...connectors,
  ...sandbox,
  ...race,
  ...leaderboard,
  ...exploration,
  ...receiptReview,
  ...approvalDag,
  ...connections,
  ...binding,
  ...evidenceImport,
  ...evidence,
  ...evidenceRules,
  ...evidenceOntology,
  ...replyChecks,
  ...replyLabels,
  ...stars,
  ...topic,
  ...alignment,
  ...delivery,
  ...release,
  ...copilot,
  ...apm,
  ...discovery,
  ...knowledgeDifferences,
  ...strategyGuide,
  ...systemApm,
  ...workspaceHistory,
  ...directory,
  ...deskMonitor,
  ...dashboard,
  工作区基线: 'Workspace baseline',
  策略修订: 'Policy revision',
  '目标智能体没有标注样本，请补充后重新评测。': 'Add labeled samples for the target agent before retesting.',
  目标智能体样本: 'Target agent samples',
  ...observability,
  ...abResults,
  ...training,
  ...taskReview,
  ...ttsReview,
  ...ttsPlayer,
  ...trainingFields,
  ...frequency,
  ...trajectoryReview,
  ...sessionBrief,
  ...turnOps,
}

// The same source label can address a visitor or name an internal review
// state. Resolve the feature's own labels first, keeping shared fallbacks.
function translator(labels?: Record<string, string>) {
  return (message: string) => {
    if (!message) return message
    const key = message.trim()
    if (labels && Object.hasOwn(labels, key)) return message.replace(key, () => labels[key])
    if (Object.hasOwn(english, key)) return message.replace(key, () => english[key])
    const prefix = key.split(' · ', 1)[0]
    if (prefix !== key && Object.hasOwn(sandbox, prefix))
      return message.replace(prefix, () => english[prefix])
    return message
  }
}

export const translate = translator()
export const scoped = {
  support: translator(support),
  taskReview: translator(taskReview),
  race: translator(race),
  leaderboard: translator(leaderboard),
  dashboard: translator(dashboard),
}
