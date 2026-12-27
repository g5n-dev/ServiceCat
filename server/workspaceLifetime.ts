import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isSqliteBusy } from './sqliteError.ts'

export class WorkspaceInUse extends Error {
  constructor() {
    super('此工作区已有运行中的服务。请使用现有服务，或停止它后再启动。')
    this.name = 'WorkspaceInUse'
  }
}

// Authority must precede reading jobs, running migrations and recovery.
// A reserved lock on a separate, empty SQLite file never holds the live
// database open in a transaction. The OS releases it on process exit.
// Never unlink the file: a contender could then lock a different inode.
export function workspaceWriter(dir: string) {
  const file = join(dir, 'studio-writer.sqlite')
  const owner = new DatabaseSync(file)
  try {
    chmodSync(file, 0o600)
    owner.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE')
    return owner
  } catch (error) {
    owner.close()
    if (isSqliteBusy(error)) throw new WorkspaceInUse()
    throw error
  }
}

type Resource = { close(): void }

// Failed startup must not strand a writer or leave a recovering queue live.
// Close in reverse dependency order, even if an individual close fails.
export function closeResources(resources: Iterable<Resource>) {
  const failures: unknown[] = []
  for (const resource of resources) {
    try {
      resource.close()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length) throw new AggregateError(failures, '部分工作区资源未正常关闭')
}

export function workspaceLifetime() {
  const items: Resource[] = []
  return {
    keep<T extends Resource>(resource: T) {
      items.push(resource)
      return resource
    },
    close() {
      closeResources(items.splice(0).reverse())
    },
  }
}
