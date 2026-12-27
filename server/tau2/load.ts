/**
 * Load and schema-validate bundled upstream τ²-bench task collections.
 *
 * Reads each domain's vendored task file through the registry, unwraps the
 * upstream collection shape, and returns validated tasks plus per-record
 * schema errors. This is validation only; no environment is constructed and
 * no score is produced.
 */

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { validateTaskCollection, type CollectionValidation } from './schema.ts'
import { DOMAIN_REGISTRATIONS, type DomainRegistration } from './registry.ts'

export interface LoadedDomain extends CollectionValidation {
  domain: string
  file: string
  upstreamTaskCount: number
  bundledTaskCount: number
  status: DomainRegistration['status']
}

/** Load one bundled domain by name. Throws if the file is missing or unreadable. */
export function loadDomainTasks(domain: string, dataDir: string): LoadedDomain {
  const reg = DOMAIN_REGISTRATIONS.find((r) => r.domain === domain)
  if (!reg || !reg.taskFile) throw new Error(`No vendored task file for domain "${domain}"`)
  const path = join(dataDir, reg.taskFile)
  if (!existsSync(path)) throw new Error(`Missing bundled task file: ${path}`)
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  const collection = validateTaskCollection(raw)
  return {
    domain,
    file: reg.taskFile,
    upstreamTaskCount: reg.upstreamTaskCount,
    bundledTaskCount: reg.bundledTaskCount,
    status: reg.status,
    ...collection,
  }
}

/** Load every vendored domain collection. */
export function loadAllDomains(dataDir: string): LoadedDomain[] {
  return DOMAIN_REGISTRATIONS.filter((r) => r.taskFile).map((r) => loadDomainTasks(r.domain, dataDir))
}
