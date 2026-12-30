export const areas = [
  'agents',
  'planners',
  'prompts',
  'flows',
  'rules',
  'policy',
  'interruption',
  'cards',
  'models',
  'capabilities',
  'connections',
] as const
export type Area = (typeof areas)[number]
export type WorkspaceVersion = {
  seq: number
  policyRevision: number
  at: number
  operator: string
  kind: 'change' | 'checkpoint' | 'experiment' | 'release' | 'rollback'
  changed: Area[]
  manifest: Record<Area, string>
  note?: string
  backupId?: string
  snapshotId?: string
  reportId?: string
  requestId?: string
  ab?: boolean
}
export const maxVersions = 100
