/**
 * Provenance constants for the τ²-bench adapter.
 *
 * The upstream commit is read from `data/tau2/upstream-manifest.json` so the
 * recorded lineage always references the exact upstream snapshot that the
 * bundled data was taken from. Nothing here implies an official leaderboard
 * result: the adapter never calls the official cloud evaluator.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface UpstreamManifest {
  sourceUrl: string
  commit: string
  commitDate: string
  adapterVersion: string
  bundled: string[]
  note: string
}

function readManifest(dataDir: string): UpstreamManifest {
  return JSON.parse(readFileSync(join(dataDir, 'upstream-manifest.json'), 'utf8')) as UpstreamManifest
}

let cached: { dataDir: string; manifest: UpstreamManifest } | null = null

export function getManifest(dataDir: string): UpstreamManifest {
  if (cached && cached.dataDir === dataDir) return cached.manifest
  const manifest = readManifest(dataDir)
  cached = { dataDir, manifest }
  return manifest
}

export const ADAPTER_VERSION = '0.1.0-deterministic'

/** Explicit banner attached to every generated report and lineage record. */
export const NO_OFFICIAL_SCORE_BANNER =
  '未运行官方云端榜单：本结果来自本地确定性适配器与模拟环境/模拟用户，不构成 τ²-bench 官方分数。'
