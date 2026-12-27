/**
 * Local adapter registry mirroring the upstream domain registry seam.
 *
 * Upstream registers one environment constructor per domain in a global
 * registry (`src/tau2/registry.py`). This registry resolves the same domain
 * names to adapter environments. Only the bundled `mock` domain is wired;
 * the other upstream domains are listed as unresolved so the gap audit can
 * report them explicitly instead of pretending they are covered.
 */

import { join } from 'node:path'
import type { EnvironmentAdapter } from './env.ts'
import { MockEnvironment } from './env.ts'

export type DomainStatus = 'wired' | 'unresolved'

export interface DomainRegistration {
  domain: string
  status: DomainStatus
  /** Full upstream task count measured at the recorded commit. */
  upstreamTaskCount: number
  /** Number of tasks vendored for schema validation. */
  bundledTaskCount: number
  /** Bundled task file relative to the data root, when present. */
  taskFile: string | null
  note: string
}

/** Domains registered upstream at the recorded commit, with their adapter status. */
export const DOMAIN_REGISTRATIONS: DomainRegistration[] = [
  { domain: 'mock', status: 'wired', upstreamTaskCount: 10, bundledTaskCount: 10, taskFile: 'domains/mock/tasks.json', note: 'Bundled deterministic in-memory environment.' },
  { domain: 'airline', status: 'unresolved', upstreamTaskCount: 50, bundledTaskCount: 50, taskFile: 'domains/airline/tasks.json', note: 'Task set vendored for schema validation only; the Python DB/policy/tools environment is not re-implemented.' },
  { domain: 'retail', status: 'unresolved', upstreamTaskCount: 114, bundledTaskCount: 114, taskFile: 'domains/retail/tasks.json', note: 'Task set vendored for schema validation only; the Python DB/policy/tools environment is not re-implemented.' },
  { domain: 'telecom', status: 'unresolved', upstreamTaskCount: 2285, bundledTaskCount: 20, taskFile: 'domains/telecom/tasks_small.json', note: 'Only tasks_small.json (20) is vendored; tasks_full.json (2285) is not. Python environment not re-implemented.' },
  { domain: 'banking_knowledge', status: 'unresolved', upstreamTaskCount: 97, bundledTaskCount: 97, taskFile: 'domains/banking_knowledge/tasks.json', note: 'Task set vendored for schema validation only; the knowledge retrieval pipeline is not re-implemented.' },
  { domain: 'intake', status: 'unresolved', upstreamTaskCount: 200, bundledTaskCount: 200, taskFile: 'domains/intake/tasks.json', note: 'Scaffold task bank vendored for schema validation only; the outbound elicitation environment is not re-implemented.' },
]

/**
 * Resolve an environment adapter for a domain.
 *
 * @param domain domain name
 * @param dataDir bundled data root (`data/tau2`)
 * @throws Error if the domain is known but unresolved
 */
export function resolveEnvironment(domain: string, dataDir: string): EnvironmentAdapter {
  const registration = DOMAIN_REGISTRATIONS.find((r) => r.domain === domain)
  if (!registration) throw new Error(`Unknown domain: ${domain}`)
  if (registration.status !== 'wired') {
    throw new Error(`Domain "${domain}" is unresolved in this adapter (${registration.note})`)
  }
  return MockEnvironment.fromSnapshot(join(dataDir, 'domains', 'mock'))
}

export function listRegistrations(): DomainRegistration[] {
  return [...DOMAIN_REGISTRATIONS]
}
