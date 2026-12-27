import { closeResources } from './workspaceLifetime.ts'
import { auditOutbox } from './auditOutbox.ts'
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Router } from 'express'
import { z } from 'zod'
import { tenantCredentials, type Credentials, type createAuth } from './auth.ts'
import { readTokenReport } from './usage.ts'
import type { TokensReport } from '../usage.ts'
import type { openStore } from './store.ts'

type TenantWorkspace = {
  auth: Pick<ReturnType<typeof createAuth>, 'count' | 'identify' | 'revokeAll'>
  store: Pick<
    ReturnType<typeof openStore>,
    'state' | 'tokenUsage' | 'commitConfig' | 'emit' | 'save' | 'acceptAudit'
  >
  close(): void
}
type Tenant = {
  slug: string
  name: string
  enabled: number
  createdAt: number
  users: number
  sessions: number
}
const name = z.string().trim().min(1).max(64)
const slug = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/)
  .refine((s) => s !== 'default')
const create = z.object({ name, slug, password: z.string().min(8).max(128) }).strict()
const patch = z
  .object({ name: name.optional(), enabled: z.boolean().optional() })
  .strict()
  .refine((p) => p.name || p.enabled !== undefined)

// Only the platform workspace mounts this router. Credentials, config and live
// runtime objects are never obtained by looking up client-provided IDs in a
// shared collection. Each verified tenant has its own directory and service.
export function tenants<Workspace extends TenantWorkspace>(
  dir: string,
  open: (slug: string, dataDir: string, admin?: Credentials) => Workspace,
) {
  const root = join(dir, 'tenants')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const file = join(root, 'registry.sqlite')
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec(
    'CREATE TABLE IF NOT EXISTS registry(slug TEXT PRIMARY KEY, name TEXT, enabled INTEGER, createdAt INTEGER, users INTEGER, sessions INTEGER)',
  )
  db.prepare('INSERT OR IGNORE INTO registry VALUES(?,?,1,?,0,0)').run('default', '默认工作空间', Date.now())
  db.exec('CREATE TABLE IF NOT EXISTS deferred(slug TEXT PRIMARY KEY, oldName TEXT)')
  const rows = db.prepare('SELECT * FROM registry ORDER BY rowid')
  const get = (id: string) => db.prepare('SELECT * FROM registry WHERE slug=?').get(id) as Tenant | undefined
  const active = new Map<string, Workspace>()
  const outbox = auditOutbox(db, (entry) => active.get('default')!.store.acceptAudit(entry))
  const deferred = db.prepare('SELECT oldName FROM deferred WHERE slug=?')
  // The registry owns tenant names. Persist a rename with its previous name in the
  // same transaction, then project it into the independent workspace database.
  function syncName(id: string, name: string, { store }: Workspace) {
    const pending = deferred.get(id)
    if (!pending) return
    try {
      const settings = store.state.settings
      // A tenant that chose its own display name keeps it, also on replay.
      if (settings.workspace === pending.oldName && settings.workspace !== name) {
        store.commitConfig(() => {
          store.state.settings = { ...settings, workspace: name }
          store.emit('config.tenant.renamed')
        })
      }
      db.prepare('DELETE FROM deferred WHERE slug=?').run(id)
    } catch {
      // A subsequent PATCH or restart retries. A committed projection is idempotent.
      console.warn('租户工作空间名称待同步', id)
    }
  }
  function info(row: Tenant) {
    const w = active.get(row.slug)
    return {
      ...row,
      name: row.slug === 'default' ? w!.store.state.settings.workspace : row.name,
      enabled: !!row.enabled,
      ...(row.enabled && deferred.get(row.slug) ? { nameSyncPending: true } : {}),
      users: w?.auth.count() ?? row.users,
      sessions: w?.store.state.sessions.length ?? row.sessions,
    }
  }
  function init(platform: Workspace) {
    active.set('default', platform)
    outbox.flush()
    for (const row of rows.all() as Tenant[]) {
      if (row.slug === 'default' || !row.enabled) continue
      const current = open(slug.parse(row.slug), join(root, row.slug))
      syncName(row.slug, row.name, current)
      active.set(row.slug, current)
    }
  }
  // Use only registry identities. A report must not start a disabled
  // workspace, run a migration, or expose a transcript or connection.
  function tokenReport(): TokensReport {
    const current = active.get('default')!.store.tokenUsage()
    const result: TokensReport & { tenants: { id: string; name: string }[] } = {
      ...current,
      rows: [],
      tenants: [],
    }
    for (const row of rows.all() as Tenant[]) {
      const id = row.slug
      const workspace = active.get(id)
      let report: TokensReport
      if (id === 'default') report = current
      else if (workspace) report = workspace.store.tokenUsage()
      else {
        const archive = new DatabaseSync(join(root, slug.parse(id), 'studio.sqlite'), { readOnly: true })
        try {
          const tables = archive
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('events','token_usage') LIMIT 1",
            )
            .get()
          if (!tables) throw new Error('租户数据缺失')
          report = readTokenReport(archive)
        } finally {
          archive.close()
        }
      }
      result.tenants.push({ id, name: info(row).name })
      for (const bucket of report.rows) result.rows.push({ ...bucket, tenantId: id })
    }
    return result
  }

  function audit(slug: string, action: string, operator: string) {
    outbox.enqueue('platform.tenant.' + action, { slug, operator })
  }
  const router = Router()
  router.use((_req, res, next) => {
    if (res.locals.user.role !== 'admin') {
      res.status(403).json({ error: '仅平台管理员可以管理租户' })
      return
    }
    next()
  })
  router.get('/', (_req, res) => res.json((rows.all() as Tenant[]).map(info)))
  router.post('/', async (req, res) => {
    const input = create.parse(req.body)
    const credentials = await tenantCredentials(input.password)
    const id = input.slug
    if (get(id)) {
      res.status(409).json({ error: '租户标识已存在' })
      return
    }
    if (active.get('default')?.auth.identify(req)?.id !== res.locals.user.id) {
      res.sendStatus(403)
      return
    }
    const directory = join(root, id)
    let w: Workspace | undefined
    let created = false
    db.exec('BEGIN IMMEDIATE')
    try {
      if (!db.prepare('INSERT INTO registry VALUES(?,?,1,?,1,0)').run(id, input.name, Date.now()).changes)
        throw Error('租户未创建')
      audit(id, 'created', res.locals.user.name)
      mkdirSync(directory, { mode: 0o700 })
      created = true
      w = open(id, directory, credentials)
      w.store.state.settings.workspace = input.name
      w.store.state.settings.operator = '客服'
      w.store.save(true)
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction !== false) db.exec('ROLLBACK')
      w?.close()
      // Only a new, unpublished directory allocated by this request is ours.
      if (created) rmSync(directory, { recursive: true })
      throw error
    }
    active.set(id, w)
    outbox.flush()
    res.status(201).json(info(get(id)!))
  })
  router.patch('/:slug', (req, res) => {
    const id = slug.parse(req.params.slug)
    const old = get(id)
    if (!old) {
      res.status(404).json({ error: '租户不存在' })
      return
    }
    const changes = patch.parse(req.body)
    const row = { ...info(old), ...changes }
    const w = active.get(id)
    let current = w
    db.exec('BEGIN IMMEDIATE')
    try {
      // A previous projection can be durable even if deleting its marker failed.
      // Advance the baseline only if the live name matches the last registry value.
      if (w?.store.state.settings.workspace === old.name)
        db.prepare('UPDATE deferred SET oldName=? WHERE slug=?').run(old.name, id)
      if (old.name !== row.name) db.prepare('INSERT OR IGNORE INTO deferred VALUES(?,?)').run(id, old.name)
      const updated = db
        .prepare('UPDATE registry SET name=?,enabled=?,users=?,sessions=? WHERE slug=?')
        .run(row.name, Number(row.enabled), row.users, row.sessions, id)
      if (!updated.changes) throw Error('租户未更新')
      audit(id, !row.enabled ? 'disabled' : !w ? 'enabled' : 'updated', res.locals.user.name)
      if (row.enabled && !current) {
        current = open(id, join(root, id))
        // A crash just after disabling may have interrupted credential cleanup.
        // Revoke while the registry still marks this workspace disabled.
        current.auth.revokeAll()
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      if (current && !w) current.close()
      throw error
    }
    let closeFailed = false
    if (row.enabled && current) {
      syncName(id, row.name, current)
      active.set(id, current)
    } else if (w) {
      active.delete(id)
      try {
        w.auth.revokeAll()
      } catch {
        console.warn('租户已停用，重新启用前将再次清理登录', id)
      }
      // Disable is already durable. A failed final checkpoint must not
      // masquerade as a rejected registry change or suppress its audit.
      try {
        w.close()
      } catch {
        closeFailed = true
        console.warn('租户已停用，关闭工作区时保存失败', id)
      }
    }
    outbox.flush()
    const result = info(get(id)!)
    if (closeFailed) return res.status(202).json({ ...result, closeFailed })
    res.status(result.nameSyncPending ? 202 : 200).json(result)
  })
  return {
    init,
    tokenReport,
    router,
    resolve: (id: string) => active.get(id),
    close() {
      const all = [...active.values()].reverse()
      active.clear()
      closeResources([...all, db])
    },
  }
}
