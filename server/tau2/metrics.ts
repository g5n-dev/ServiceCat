/**
 * Aggregation and Pass^k metrics for the τ²-bench adapter.
 *
 * Two scores are kept distinct, matching how the upstream leaderboard books
 * them:
 * - **Mean reward (official-style average)**: average trial reward within a
 *   task, average tasks within a cell, average cells equally. This mirrors
 *   `tau2.metrics.benchmark._summarize`, which is the only released benchmark
 *   score.
 * - **Pass^k (all-k)**: a task passes only when *every* one of its first k
 *   scored trials reaches a full reward of exactly `1.0`. This follows the
 *   upstream Pass^3 semantics in `runner/pass3.py`, where `passed_all` is
 *   `all(row[task] == 1.0 for row in conditions)` — an all-pass conjunction,
 *   NOT the independent-sample pass@k (at-least-one) definition.
 *
 * The upstream crossed voice-condition Pass^3 (`runner/pass3.py`, R/C/S seeds)
 * is a separate design and is not implemented here; `pass3` there divides
 * `passed_all` by the number of scored tasks.
 *
 * Infrastructure-errored trials are excluded from the denominator, as upstream
 * does. Missing/unscored trials are surfaced and block a complete score.
 */

import { TrialStatus, type RewardInfo, type TerminationReason } from './protocol.ts'

export interface MetricTrial {
  taskId: string
  domain: string
  language: string
  trial: number
  status: (typeof TrialStatus)[keyof typeof TrialStatus]
  reward: number | null
  rewardInfo: RewardInfo | null
  simulationId: string
  terminationReason: TerminationReason | null
}

export interface TaskSummary {
  taskId: string
  scored: number
  errored: number
  meanReward: number | null
  bestReward: number | null
  /** True iff every scored trial among the first k is a full pass (reward === 1.0). */
  passAllK: boolean
}

export interface PassKReport {
  trials: number
  scored: number
  errored: number
  unscored: number
  missing: number
  /** Official-style mean reward across tasks (cells equal-weighted where known). */
  meanReward: number | null
  /** Fraction of scored tasks passing the all-k conjunction. */
  passK: number | null
  k: number
  /** Full-pass threshold; upstream counts a pass as reward exactly 1.0. */
  threshold: number
  tasks: TaskSummary[]
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length
}

/** Upstream full-pass predicate: reward is exactly 1.0. */
function isFullPass(reward: number | null | undefined): boolean {
  return reward === 1
}

/**
 * Compute the official-style mean reward and the all-k Pass^k.
 *
 * @param trials collected trials
 * @param k number of trials per task considered for the all-k conjunction
 * @param threshold full-pass reward (default 1.0, matching upstream)
 */
export function summarize(trials: MetricTrial[], k: number, threshold = 1): PassKReport {
  const byTask = new Map<string, MetricTrial[]>()
  for (const t of trials) {
    const list = byTask.get(t.taskId) ?? []
    list.push(t)
    byTask.set(t.taskId, list)
  }

  const tasks: TaskSummary[] = []
  for (const [taskId, list] of byTask) {
    const scored = list.filter((t) => t.status === TrialStatus.SCORED)
    const errored = list.filter((t) => t.status === TrialStatus.ERROR).length
    const rewards = scored.map((t) => t.reward ?? 0)
    const meanReward = rewards.length ? mean(rewards) : null
    const bestReward = rewards.length ? Math.max(...rewards) : null
    const firstK = scored.slice(0, k)
    // All-k conjunction: a task passes only if every considered trial fully passes.
    const passAllK = firstK.length > 0 && firstK.every((t) => isFullPass(t.reward) && (t.reward ?? 0) >= threshold)
    tasks.push({ taskId, scored: scored.length, errored, meanReward, bestReward, passAllK })
  }

  const scoredTrials = trials.filter((t) => t.status === TrialStatus.SCORED).length
  const erroredTrials = trials.filter((t) => t.status === TrialStatus.ERROR).length
  const unscoredTrials = trials.filter((t) => t.status === TrialStatus.UNSCORED).length
  const missingTrials = trials.filter((t) => t.status === TrialStatus.MISSING).length

  const taskMeans = tasks.map((t) => t.meanReward).filter((v): v is number => v !== null)
  const meanReward = taskMeans.length ? mean(taskMeans) : null
  const scoredTasks = tasks.filter((t) => t.scored > 0)
  const passK = scoredTasks.length ? mean(scoredTasks.map((t) => (t.passAllK ? 1 : 0))) : null

  return {
    trials: trials.length,
    scored: scoredTrials,
    errored: erroredTrials,
    unscored: unscoredTrials,
    missing: missingTrials,
    meanReward,
    passK,
    k,
    threshold,
    tasks,
  }
}
