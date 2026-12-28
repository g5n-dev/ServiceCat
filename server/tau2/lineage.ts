/**
 * Trajectory and lineage persistence.
 *
 * Every simulated trial is written as one append-only JSONL record carrying
 * the full message trajectory, tool calls, reward breakdown, environment
 * hashes, and provenance (upstream commit, adapter version, agent name).
 * This keeps each result reproducible: a failed case can be replayed from its
 * recorded messages and task reference.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { SimulationRun } from './protocol.ts'

export interface LineageRecord extends SimulationRun {
  taskRef: {
    id: string
    purpose: string | null
    reward_basis: string[] | null
  }
  taskPrompt: string
  envHashes: { agent: string | null; user: string | null }
}

export function appendLineage(path: string, record: LineageRecord): void {
  if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, JSON.stringify(record) + '\n', 'utf8')
}

export function writeLineage(path: string, records: LineageRecord[]): void {
  if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
}

export function loadLineage(path: string): LineageRecord[] {
  if (!existsSync(path)) return []
  const text = readFileSync(path, 'utf8').trim()
  if (!text) return []
  return text.split('\n').map((line) => JSON.parse(line) as LineageRecord)
}
