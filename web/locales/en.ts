import trajectoryReview from './trajectoryReview'
import training from './training'
import trainingFields from './trainingFields'
import receiptReview from './receiptReview'
import approvalDag from './approvalDag'
import deskMonitor from './deskMonitor'
import dashboard from './dashboard'
import directory from './directory'
import workspaceHistory from './workspaceHistory'
import systemApm from './systemApm'
import observability from './observability'
import abResults from './abResults'
import strategyGuide from './strategyGuide'
import evidenceOntology from './evidenceOntology'
import knowledgeDifferences from './knowledgeDifferences'
import apm from './apm'
import copilot from './copilot'
import release from './release'
import delivery from './delivery'
import alignment from './alignment'
import topic from './topic'
import stars from './stars'
import replyLabels from './replyLabels'
import replyChecks from './replyChecks'
import evidenceRules from './evidenceRules'
import evidence from './evidence'
import evidenceImport from './evidenceImport'
import exploration from './exploration'
import sandbox from './sandbox'
import connections from './connections'
import binding from './binding'
import connectors from './connectors'
import quickModel from './quickModel'
import annotations from './annotations'
import { playEnglish } from './challenge-play'
import { compareAssignEnglish } from './compare-assign'
import challenges from './challenges'
import sessionPicker from './sessionPicker'
import sessionCompare from './sessionCompare'
import automation from './automation'
import experiments from './experiments'
import badcases from './badcases'
import prompts from './prompts'
import comparison from './comparison'
import quality from './quality'
import admin from './admin'
import discovery from './discovery'
import studio from './studio'
import support from './support'
import common from './common'

// Localize only interface copy. Customer text, prompts, uploaded files and
// knowledge content are never submitted to a translator or rewritten.
const english: Record<string, string> = {
  ...admin,
  ...studio,
  ...support,
  ...common,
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
  ...trainingFields,
  ...trajectoryReview,
}

export function translate(message: string) {
  if (!message) return message
  const key = message.trim()
  if (!Object.hasOwn(english, key)) {
    const prefix = key.split(' · ', 1)[0]
    if (prefix !== key && Object.hasOwn(sandbox, prefix))
      return message.replace(prefix, () => english[prefix])
    return message
  }
  return message.replace(key, () => english[key])
}
