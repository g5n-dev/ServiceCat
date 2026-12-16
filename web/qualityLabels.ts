import type { InspectionRule, Thresholds } from '../qualityConfig'

export const metricLabels = {
  minPassRate: '用例通过率',
  maxRegressions: '回退用例数',
  maxBlockedRate: '拦截率',
  maxApprovalRate: '审批率',
  maxCallsPerCase: '平均调用次数',
  minSamples: '有效样本数',
} satisfies Record<keyof Thresholds, string>

export const ruleLabels = {
  unmatched: '意图未匹配',
  blocked: '策略拦截',
  failure: '执行异常',
  slow: '回复超时',
  lowConfidence: '低置信度',
  interrupted: '回复被打断',
} satisfies Record<InspectionRule, string>
