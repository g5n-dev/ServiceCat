import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, renameSync, rmSync, writeFileSync } from 'node:fs'

// Synchronous compensation for an ordinary write failure. This does not
// replace crash recovery across two independent persistence mechanisms.
export function commitPrivateFile(path: string, next: object, commit: () => void) {
  // Keep the previous ciphertext on the same filesystem so a rejected SQLite
  // write can roll back by rename even if the volume is out of space.
  const temporary = path + '.' + randomUUID()
  const previous = existsSync(path) ? temporary + '.previous' : undefined
  try {
    writeFileSync(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
    if (previous) linkSync(path, previous)
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    if (previous) rmSync(previous, { force: true })
    throw error
  }
  try {
    commit()
  } catch (error) {
    if (previous) renameSync(previous, path)
    else rmSync(path)
    throw error
  }
  if (previous) {
    try {
      rmSync(previous)
    } catch {
      // A cleanup error cannot undo an already committed configuration.
      console.warn('配置已更新，旧文件备份未能清理')
    }
  }
}
