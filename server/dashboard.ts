import type { DatabaseSync } from 'node:sqlite'
import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import type { User } from '../workspaceContracts.ts'
import {
  dashboardDefaults,
  dashboardFields,
  metricIds,
  periods,
  type DashboardSettings,
} from '../dashboard.ts'

const dashboardLayout = z.strictObject({
  range: z.enum(periods),
  metrics: z
    .array(z.enum(metricIds))
    .min(1)
    .max(64)
    .transform((items) => [...new Set(items)])
    .refine((items) => items.length <= 6),
})
const dashboardUpdate = dashboardLayout.extend({
  version: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER - 1),
})

type Owner = { id: string; role: 'admin' | 'operator' }

// The provider is scoped to one tenant. Writes must compare and advance the
// version atomically, returning false only when another writer got there first.
export type LayoutStore = {
  read(userId: string, role: Owner['role']): Promise<{ body: string; version: number } | undefined>
  write(userId: string, role: Owner['role'], version: number, body: string): Promise<boolean>
}

function decode(value: unknown): unknown {
  if (typeof value !== 'string') return
  try {
    return JSON.parse(value)
  } catch {
    return
  }
}

// Keep the existing account foreign key and the tenant's connection. A personal
// layout never enters the shared workspace document, its history or its events.
function sqliteLayouts(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS dashboard_layouts (
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('admin','operator')),
      version INTEGER NOT NULL CHECK(version>=1),
      period TEXT NOT NULL CHECK(period IN ('hour','day','week','month')),
      metrics TEXT NOT NULL CHECK(json_valid(metrics) AND json_type(metrics)='array' AND json_array_length(metrics) BETWEEN 1 AND 6),
      PRIMARY KEY(account_id,role)
    ) WITHOUT ROWID;`)
  const read = db.prepare(
    'SELECT version,period,metrics FROM dashboard_layouts WHERE account_id=? AND role=?',
  )
  const insert = db.prepare(`INSERT INTO dashboard_layouts(account_id,role,version,period,metrics)
    VALUES(?,?,1,?,?) ON CONFLICT(account_id,role) DO NOTHING`)
  const update = db.prepare(`UPDATE dashboard_layouts SET period=?,metrics=?,version=version+1
    WHERE account_id=? AND role=? AND version=?`)
  return {
    read({ id, role }: Owner) {
      const row = read.get(id, role)
      return (
        row && { version: Number(row.version), layout: { range: row.period, metrics: decode(row.metrics) } }
      )
    },
    write({ id, role }: Owner, { range, metrics, version }: DashboardSettings) {
      const data = JSON.stringify(metrics)
      const result =
        version === 0 ? insert.run(id, role, range, data) : update.run(range, data, id, role, version)
      return !!result.changes
    },
  }
}

function unavailable(res: Response) {
  return res.status(503).json({ error: '个人看板存储暂不可用，请稍后重试' })
}

export function dashboardRoutes(
  db: DatabaseSync,
  identify: (req: Request) => User | undefined,
  storage?: LayoutStore,
) {
  const router = Router()
  const source = storage ? { remote: storage } : { local: sqliteLayouts(db) }
  // Re-check the original account and role after external I/O. A role change,
  // logout or tenant shutdown may have revoked the session in the meantime.
  function owner(req: Request, res: Response, expected?: Owner): Owner | undefined {
    const user = identify(req)
    if (
      user &&
      (user.role === 'admin' || user.role === 'operator') &&
      !/\/api\/client\//i.test(req.baseUrl) &&
      (!expected || (user.id === expected.id && user.role === expected.role))
    ) {
      // Another tab can replace the login cookie while this page still shows
      // the previous account. These hints only reject stale requests.
      const { expectedAccountId, expectedRole } = req.query
      if (
        (expectedAccountId !== undefined || expectedRole !== undefined) &&
        (expectedAccountId !== user.id || expectedRole !== user.role)
      ) {
        res.status(412).json({ error: '登录账号或角色已变更，请刷新页面后重试' })
        return
      }
      return { id: user.id, role: user.role }
    }
    res.status(user ? 403 : 401).json({ error: user ? '仅管理员和运营可配置个人看板' : '请先登录' })
  }
  router.get('/', async (req, res) => {
    const current = owner(req, res)
    if (!current) return
    let saved
    if (source.local) saved = source.local.read(current)
    else {
      let row
      try {
        row = await source.remote.read(current.id, current.role)
      } catch {
        return unavailable(res)
      }
      if (!owner(req, res, current)) return
      saved = row && { version: row.version, layout: decode(row.body) }
    }
    // Preserve the revision of damaged or obsolete layouts so a user can
    // safely replace them. Never expose retired or newly restricted metrics.
    if (saved && (!Number.isSafeInteger(saved.version) || saved.version < 1)) return unavailable(res)
    const parsed = saved && dashboardLayout.safeParse(saved.layout)
    const allowed = dashboardFields(current.role)
    const layout =
      parsed?.success && parsed.data.metrics.every((id) => allowed.includes(id))
        ? parsed.data
        : dashboardDefaults(current.role)
    res.json({ version: saved?.version ?? 0, ...layout })
  })
  router.put('/', async (req, res) => {
    const current = owner(req, res)
    if (!current) return
    const draft = dashboardUpdate.parse(req.body)
    const { version, range, metrics } = draft
    const allowed = dashboardFields(current.role)
    if (!metrics.every((id) => allowed.includes(id)))
      return res.status(400).json({ error: '所选指标不适用于当前角色' })
    let written
    if (source.local) written = source.local.write(current, draft)
    else {
      try {
        written = await source.remote.write(
          current.id,
          current.role,
          version,
          JSON.stringify({ range, metrics }),
        )
      } catch {
        return unavailable(res)
      }
      if (!owner(req, res, current)) return
    }
    if (!written) return res.status(409).json({ error: '个人看板已更新，请刷新后重试' })
    res.json({ version: version + 1, range, metrics })
  })
  return router
}
