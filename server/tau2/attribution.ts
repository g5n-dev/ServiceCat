/**
 * Failure attribution for τ²-bench adapter trials.
 *
 * Maps a reward breakdown and termination reason onto a concrete failure
 * cause, so a failed trial can be turned into a ServiceCat regression case
 * with a reproducible diagnostic trail. Causes are aligned to the upstream
 * reward components; they are diagnostics, not an official leaderboard verdict.
 */

import { RewardType, type EvaluationCriteria, type RewardInfo, type TerminationReason } from './protocol.ts'
import { SCORED_TERMINATION } from './protocol.ts'

export type FailureCause =
  | 'success'
  | 'premature_termination'
  | 'db_mismatch'
  | 'env_assertion_failed'
  | 'action_not_matched'
  | 'communication_missing'
  | 'nl_unjudged'
  | 'no_evaluation_criteria'
  | 'unknown'

export interface Attribution {
  cause: FailureCause
  component: string | null
  passed: boolean
  detail: string
  evidence: Record<string, boolean> | null
}

export function attribute(
  criteria: EvaluationCriteria | null | undefined,
  rewardInfo: RewardInfo | null,
  terminationReason: TerminationReason,
): Attribution[] {
  if (!SCORED_TERMINATION.has(terminationReason)) {
    return [
      {
        cause: 'premature_termination',
        component: null,
        passed: false,
        detail: `Run ended with ${terminationReason}; upstream scores premature stops as 0.`,
        evidence: null,
      },
    ]
  }
  if (!criteria) {
    return [{ cause: 'no_evaluation_criteria', component: null, passed: true, detail: 'No evaluation criteria.', evidence: null }]
  }
  if (!rewardInfo) {
    return [{ cause: 'unknown', component: null, passed: false, detail: 'No reward info recorded.', evidence: null }]
  }

  const attributions: Attribution[] = []
  const basis = new Set(criteria.reward_basis)

  if (basis.has(RewardType.DB)) {
    const dbMatch = rewardInfo.db_check?.db_match ?? false
    attributions.push({
      cause: dbMatch ? 'success' : 'db_mismatch',
      component: RewardType.DB,
      passed: dbMatch,
      detail: dbMatch ? 'Predicted DB matches gold end state.' : 'Predicted DB differs from the gold end state.',
      evidence: null,
    })
  }
  if (basis.has(RewardType.ENV_ASSERTION)) {
    const checks = rewardInfo.env_assertions ?? {}
    const passed = Object.values(checks).every(Boolean)
    attributions.push({
      cause: passed ? 'success' : 'env_assertion_failed',
      component: RewardType.ENV_ASSERTION,
      passed,
      detail: passed ? 'All environment assertions passed.' : 'One or more environment assertions failed.',
      evidence: checks,
    })
  }
  if (basis.has(RewardType.ACTION)) {
    const checks = rewardInfo.action_checks ?? {}
    const passed = Object.values(checks).every(Boolean)
    attributions.push({
      cause: passed ? 'success' : 'action_not_matched',
      component: RewardType.ACTION,
      passed,
      detail: passed ? 'All reference actions were matched.' : 'A reference action was not matched by an agent tool call.',
      evidence: checks,
    })
  }
  if (basis.has(RewardType.COMMUNICATE)) {
    const checks = rewardInfo.communicate_checks ?? {}
    const passed = Object.values(checks).every(Boolean)
    attributions.push({
      cause: passed ? 'success' : 'communication_missing',
      component: RewardType.COMMUNICATE,
      passed,
      detail: passed ? 'All required information was communicated.' : 'Required information was not communicated.',
      evidence: checks,
    })
  }
  if (basis.has(RewardType.NL_ASSERTION)) {
    attributions.push({
      cause: 'nl_unjudged',
      component: RewardType.NL_ASSERTION,
      passed: false,
      detail: 'NL assertions require the upstream LLM judge; unavailable in the deterministic adapter.',
      evidence: null,
    })
  }

  return attributions
}

/** Primary failure cause: the first non-success gated component. */
export function primaryCause(attributions: Attribution[]): Attribution {
  const failed = attributions.find((a) => !a.passed && a.cause !== 'success')
  return failed ?? attributions[0] ?? { cause: 'unknown', component: null, passed: false, detail: '', evidence: null }
}
