/**
 * Resolve bundled data and output directories for the adapter.
 * Runs from the service_cat project root.
 */

import { resolve } from 'node:path'

export function projectRoot(): string {
  return resolve(import.meta.dirname, '../..')
}

export function dataDir(): string {
  return resolve(projectRoot(), 'data/tau2')
}

export function resultsDir(): string {
  return resolve(projectRoot(), 'docs/tau2-audit/results')
}

/** Vendored official leaderboard submissions snapshot. */
export function leaderboardDir(): string {
  return resolve(projectRoot(), 'data/tau2/leaderboard')
}
