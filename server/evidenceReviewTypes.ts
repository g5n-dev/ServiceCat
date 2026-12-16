type Binding = {
  label_key: string
  batch: string
  version: string
  scope: Uint8Array | null
  review_seq: number
  node: string | null
  fingerprint: string | null
  author: string
  at: number
}
export type Decision = Binding & {
  revision: string
  action: 'confirm' | 'ignore' | 'reset'
  member_seq: Uint8Array | null
}
export type Exception = Binding & { sample: string; action: 'confirm' | 'ignore' }
export type Write = {
  revision: string | null
  action: Decision['action'] | 'accept'
  sampleId?: string
  nodeId?: string
  nodeRevision?: string
}
