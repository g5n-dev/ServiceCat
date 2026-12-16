import type { EvidenceProfile, EvidenceRow } from '../evidence.ts'
export type EvidenceRecord = EvidenceRow | Record<string, unknown>
export interface EvidenceOptions {
  baseUrl: string
  run: string
  profile?: EvidenceProfile
  profileId?: string
  timeoutMs?: number
}
export type Credentials = { token: string; tokenFile?: never } | { tokenFile: string; token?: never }
export type Totals = { added: number; updated: number; unchanged: number }
export type BatchTotals = Totals & { batches: number }
export type Receipt = Totals & { report: unknown }
export type SendOptions = { signal?: AbortSignal }
export type BatchOptions = SendOptions & {
  batchSize?: number
  onBatch?: (progress: BatchTotals) => void | Promise<void>
}
export interface EvidenceClient {
  ingest(input: string | readonly EvidenceRecord[], options?: SendOptions): Promise<Receipt>
  probe(row: EvidenceRecord, options?: SendOptions): Promise<Receipt>
  batch(
    rows: Iterable<EvidenceRecord> | AsyncIterable<EvidenceRecord>,
    options?: BatchOptions,
  ): Promise<BatchTotals>
  sidecar(
    input: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>,
    options?: BatchOptions,
  ): Promise<BatchTotals>
}
export function createEvidenceClient(options: EvidenceOptions & Credentials): EvidenceClient
