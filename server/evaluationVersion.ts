import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Evaluation } from '../shared.ts'

export const caseConflict = { error: '测试用例已变化，请重新打开后核对。' }

// A fresh run changes the verdict, not the definition a reviewer saw.
// Project only definition fields, including provenance for slot answers.
function definition({ id, agentId, text, expected, origin }: Evaluation) {
  return { id, agentId, text, expected, origin }
}
export function sameDefinition(current: Evaluation | undefined, previous: unknown) {
  if (previous === undefined) return true // clients predating optimistic checks
  if (!current || !previous || typeof previous !== 'object') return !current && previous === null
  return isDeepStrictEqual(definition(current), definition(previous as Evaluation))
}

// Configuration updates replace the array. Only compute this once per
// snapshot and stream batch. Do not retain a second copy of customer text.
const revisions = new WeakMap<Evaluation[], string>()
export function evaluationVersion(rows: Evaluation[]) {
  let token = revisions.get(rows)
  if (!token) {
    const hash = createHash('sha256')
    for (const row of rows) hash.update(JSON.stringify(definition(row))).update('\n')
    token = hash.digest('hex')
    revisions.set(rows, token)
  }
  return token
}
