import { createHash, randomBytes, randomUUID, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { createDirectory, type DirectoryAudit } from './scim.ts'
import { dashboardDefaults, dashboardFields, metricIds, periods } from '../dashboard.ts'
import { workspaceRoles, type User, type Role } from '../workspaceContracts.ts'
export type { User, Role } from '../workspaceContracts.ts'

const role = z.enum(workspaceRoles)
type Account = User & { enabled: number; salt: string; digest: string }
export const clientRoute = (req: Request) => /^\/(?:t\/[a-z0-9-]+\/)?api\/client\//.test(req.originalUrl)

const KDF = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
const password = z.string().min(8).max(128)
const name = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .transform((value) => value.normalize('NFKC').trim())
  .pipe(
    z
      .string()
      .min(1)
      .max(64)
      .regex(/^[^\u0000-\u001f\u007f]+$/u),
  )
const create = z.object({ name, password, role }).strict()
const change = z
  .object({
    password: password.optional(),
    enabled: z.boolean().optional(),
    role: role.exclude(['customer']).optional(),
  })
  .strict()
  .refine((item) => item.password !== undefined || item.enabled !== undefined || item.role !== undefined)
const login = z.object({ name, password: z.string().min(1).max(128) }).strict()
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
const encode = (token: string) => createHash('sha256').update(token).digest('hex')

function key(req: Request, expected: string) {
  for (const item of req.headers.cookie?.split(';') ?? []) {
    const [field, value] = item.trim().split('=')
    if (field === expected && /^[A-Za-z0-9_-]{43}$/.test(value)) return encode(value)
  }
}

function derive(value: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(value, salt, 64, KDF, (error, hash) => (error ? reject(error) : resolve(hash)))
  })
}
function details(
  a: Account & { directory?: string; directoryRemoved?: number; displayName?: string; externalId?: string },
) {
  return {
    id: a.id,
    name: a.name,
    role: a.role,
    enabled: Boolean(a.enabled),
    ...(a.directory && {
      directory: true,
      directoryRemoved: a.directoryRemoved ? true : undefined,
      displayName: a.displayName ?? undefined,
      externalId: a.externalId ?? undefined,
    }),
  }
}

export async function tenantCredentials(value: string) {
  const salt = randomBytes(16).toString('hex')
  return { salt, digest: (await derive(password.parse(value), salt)).toString('hex') }
}
export type Credentials = Awaited<ReturnType<typeof tenantCredentials>>
export function createAuth(
  dataDir: string,
  tenantId = 'default',
  initialAdmin?: Credentials,
  audit?: DirectoryAudit,
) {
  let closed = false
  const subscriptions = new Map<string, Set<() => void>>()
  function onRevoke(userId: string, finish: () => void) {
    const listeners = subscriptions.get(userId) ?? new Set()
    listeners.add(finish)
    subscriptions.set(userId, listeners)
    return () => {
      listeners.delete(finish)
      if (!listeners.size && subscriptions.get(userId) === listeners) subscriptions.delete(userId)
    }
  }
  function notifyRevoked(userId: string) {
    const listeners = subscriptions.get(userId)
    if (!listeners) return
    subscriptions.delete(userId)
    for (const finish of listeners) finish()
  }
  const scoped = tenantId !== 'default'
  const cookiePath = scoped ? '/t/' + tenantId + '/' : '/'
  const cookie = (req: Request) =>
    (clientRoute(req) ? 'servicecat_customer' : 'servicecat_session') + (scoped ? '_' + tenantId : '')

  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const file = join(dataDir, 'auth.sqlite')
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, normalized TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK(role IN ('admin','operator','agent','customer')), enabled INTEGER NOT NULL DEFAULT 1,
      salt TEXT NOT NULL, digest TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS logins (
      hash TEXT PRIMARY KEY, account_id TEXT REFERENCES accounts(id), guest_id TEXT, expires INTEGER NOT NULL,
      CHECK((account_id IS NULL) != (guest_id IS NULL))
    );
    CREATE TABLE IF NOT EXISTS dashboard_layouts (
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('admin','operator')),
      version INTEGER NOT NULL CHECK(version>=1),
      period TEXT NOT NULL CHECK(period IN ('hour','day','week','month')),
      metrics TEXT NOT NULL CHECK(json_valid(metrics) AND json_type(metrics)='array' AND json_array_length(metrics) BETWEEN 1 AND 6),
      PRIMARY KEY(account_id,role)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS login_owner ON logins(account_id);
    CREATE INDEX IF NOT EXISTS login_expiry ON logins(expires);`)
  const insert = db.prepare('INSERT INTO accounts(id,name,normalized,role,salt,digest) VALUES(?,?,?,?,?,?)')
  const byName = db.prepare('SELECT * FROM accounts WHERE normalized=?')
  const byId = db.prepare('SELECT * FROM accounts WHERE id=?')
  const clear = db.prepare('DELETE FROM logins WHERE hash=?')
  const clearAccount = db.prepare('DELETE FROM logins WHERE account_id=?')
  const add = db.prepare('INSERT INTO logins(hash,account_id,guest_id,expires) VALUES(?,?,?,?)')
  const lookup = db.prepare(`SELECT a.id,a.name,a.role,l.guest_id FROM logins l
    LEFT JOIN accounts a ON a.id=l.account_id
    WHERE l.hash=? AND l.expires>? AND (l.guest_id IS NOT NULL OR a.enabled=1)`)
  const prune = db.prepare('DELETE FROM logins WHERE expires<=?')
  const staff = db.prepare(
    "SELECT id,name,role FROM accounts WHERE enabled=1 AND role IN ('admin','operator','agent') ORDER BY rowid",
  )
  const initial = join(dataDir, 'admin-password')
  if (!db.prepare('SELECT 1 FROM accounts LIMIT 1').get()) {
    if (initialAdmin)
      insert.run(randomUUID(), 'admin', 'admin', 'admin', initialAdmin.salt, initialAdmin.digest)
    else {
      if (scoped) {
        db.close()
        throw new Error('未找到租户管理员账户')
      }
      const supplied = process.env.SERVICECAT_ADMIN_PASSWORD
      const value = supplied || randomBytes(18).toString('base64url')
      if (!password.safeParse(value).success) {
        db.close()
        throw new Error('SERVICECAT_ADMIN_PASSWORD 需要 8 到 128 个字符')
      }
      const salt = randomBytes(16).toString('hex')
      const digest = scryptSync(value, salt, 64, KDF).toString('hex')
      if (!supplied) writeFileSync(initial, value + '\n', { mode: 0o600, flag: 'wx', flush: true })
      insert.run(randomUUID(), 'admin', 'admin', 'admin', salt, digest)
    }
  }
  const router = Router()
  function identify(req: Request): User | undefined {
    if (closed) return
    const hash = key(req, cookie(req))
    if (!hash) return
    const row = lookup.get(hash, Date.now())
    if (!row || (clientRoute(req) && !row.guest_id && row.role !== 'customer')) return
    if (row.guest_id) return { id: String(row.guest_id), name: '匿名访客', role: 'customer' }
    return { id: String(row.id), name: String(row.name), role: row.role as Role }
  }
  function invalidate(req: Request) {
    if (closed) return
    const hash = key(req, cookie(req))
    if (hash) clear.run(hash)
  }
  // A short-lived delegated operation can re-check its issuing login without
  // retaining the full request or any plaintext cookie.
  function sessionGuard(req: Request) {
    const hash = key(req, cookie(req))
    return () => !closed && !!hash && !!lookup.get(hash, Date.now())
  }
  function issue(req: Request, res: Response, user: User, guest = false) {
    invalidate(req)
    const token = randomBytes(32).toString('base64url')
    const ttl = (user.role === 'customer' ? 720 : 12) * 3600000
    add.run(encode(token), guest ? null : user.id, guest ? user.id : null, Date.now() + ttl)
    res.cookie(cookie(req), token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: req.secure,
      path: cookiePath,
      maxAge: ttl,
    })
    return res.json({ user: { id: user.id, name: user.name, role: user.role } })
  }
  function admin(req: Request, res: Response) {
    const current = identify(req)
    if (current?.role === 'admin') return true
    res.status(current ? 403 : 401).json({ error: current ? '仅管理员可以管理账号' : '请先登录' })
    return false
  }
  router.get('/me', (req, res) => {
    res.json({ user: identify(req) })
  })
  function dashboardOwner(req: Request, res: Response) {
    const user = identify(req)
    if (user && (user.role === 'admin' || user.role === 'operator') && !/\/api\/client\//i.test(req.baseUrl))
      return user
    res.status(user ? 403 : 401).json({ error: user ? '仅管理员和运营可配置个人看板' : '请先登录' })
  }
  const readDashboard = db.prepare(
    'SELECT version,period,metrics FROM dashboard_layouts WHERE account_id=? AND role=?',
  )
  router.get('/dashboard', (req, res) => {
    const owner = dashboardOwner(req, res)
    if (!owner) return
    const saved = readDashboard.get(owner.id, owner.role)
    // Retired or newly restricted metrics must not leak through a saved layout.
    // Keep its revision so replacing it still requires a fresh read.
    const parsed =
      saved &&
      dashboardLayout.safeParse({
        range: saved.period,
        metrics: JSON.parse(String(saved.metrics)),
      })
    const allowed = dashboardFields(owner.role)
    const layout =
      parsed?.success && parsed.data.metrics.every((id) => allowed.includes(id))
        ? parsed.data
        : dashboardDefaults(owner.role)
    res.json({ version: saved?.version ?? 0, ...layout })
  })
  const firstLayout = db.prepare(`INSERT INTO dashboard_layouts(account_id,role,version,period,metrics)
    VALUES(?,?,1,?,?) ON CONFLICT(account_id,role) DO NOTHING`)
  const reviseLayout = db.prepare(`UPDATE dashboard_layouts SET period=?,metrics=?,version=version+1
    WHERE account_id=? AND role=? AND version=?`)
  router.put('/dashboard', (req, res) => {
    const owner = dashboardOwner(req, res)
    if (!owner) return
    const { version, range, metrics } = dashboardUpdate.parse(req.body)
    const allowed = dashboardFields(owner.role)
    if (!metrics.every((id) => allowed.includes(id)))
      return res.status(400).json({ error: '所选指标不适用于当前角色' })
    // Each write compares and advances the version in a single statement.
    const data = JSON.stringify(metrics)
    const result =
      version === 0
        ? firstLayout.run(owner.id, owner.role, range, data)
        : reviseLayout.run(range, data, owner.id, owner.role, version)
    if (!result.changes) return res.status(409).json({ error: '个人看板已更新，请刷新后重试' })
    res.json({ version: version + 1, range, metrics })
  })
  router.post('/guest', (req, res) => {
    const current = identify(req)
    if (current) {
      if (current.id.startsWith('guest-')) res.json({ user: current })
      else res.status(409).json({ error: '已有登录账号，请先退出登录' })
      return
    }
    issue(req, res, { id: 'guest-' + randomUUID(), name: '匿名访客', role: 'customer' }, true)
  })
  router.post('/logout', (req, res) => {
    invalidate(req)
    res.clearCookie(cookie(req), { path: cookiePath, httpOnly: true, sameSite: 'strict', secure: req.secure })
    res.json({ ok: true })
  })
  router.post('/login', async (req, res) => {
    const data = login.parse(req.body)
    const account = byName.get(data.name.toLowerCase()) as Account | undefined
    const digest = await derive(data.password, account?.salt ?? '0'.repeat(32))
    // Re-read after asynchronous hashing so a concurrent disable or password
    // change also revokes an authentication attempt already in flight.
    if (closed) {
      res.status(403).json({ error: '租户已停用' })
      return
    }
    const fresh = account && (byId.get(account.id) as Account | undefined)
    if (
      !fresh?.enabled ||
      fresh.role !== account?.role ||
      fresh.name !== account?.name ||
      !timingSafeEqual(digest, Buffer.from(fresh.digest, 'hex'))
    ) {
      res.status(401).json({ error: '账号或密码错误，或账号已停用' })
      return
    }
    if (clientRoute(req) && fresh.role !== 'customer') {
      res.status(403).json({ error: '请使用客户账户登录' })
      return
    }
    issue(req, res, fresh)
  })
  const directory = createDirectory(db, { userName: name, identify, revoked: notifyRevoked, audit })
  router.use('/directory', directory.admin)
  router.use('/users', (req, res, next) => {
    if (admin(req, res)) next()
  })
  const listing = `SELECT a.id,a.name,a.role,a.enabled,d.account_id AS directory,d.removed AS directoryRemoved,
      d.display_name AS displayName,d.external_id AS externalId
    FROM accounts a LEFT JOIN directory_members d ON a.id=d.account_id`
  router.get('/users', (_req, res) => {
    const accounts = db.prepare(listing + ' ORDER BY a.rowid').all() as Account[]
    res.json(accounts.map(details))
  })
  router.post('/users', async (req, res) => {
    const data = create.parse(req.body)
    const salt = randomBytes(16).toString('hex')
    const digest = (await derive(data.password, salt)).toString('hex')
    if (!admin(req, res)) return
    const normalized = data.name.toLowerCase()
    if (byName.get(normalized)) {
      res.status(409).json({ error: '账号名称已存在' })
      return
    }
    const id = randomUUID()
    insert.run(id, data.name, normalized, data.role, salt, digest)
    res.status(201).json(details(byId.get(id) as Account))
  })
  router.put('/users/:id', async (req, res) => {
    const data = change.parse(req.body)
    const managed = directory.managed(req.params.id)
    if (managed && (managed.removed || data.role !== undefined || data.enabled !== undefined)) {
      res.status(409).json({ error: '员工目录管理此账户的角色与启停，已移出的成员无法重置密码' })
      return
    }
    const salt = randomBytes(16).toString('hex')
    const digest = data.password ? (await derive(data.password, salt)).toString('hex') : undefined
    if (!admin(req, res)) return
    // Check the last enabled administrator under the same lock as the update.
    // Never promote a customer identity with existing customer-owned sessions.
    db.exec('BEGIN IMMEDIATE')
    let updated: Account
    let revoke: boolean
    try {
      const account = byId.get(req.params.id) as Account | undefined
      if (!account) {
        db.exec('ROLLBACK')
        res.status(404).json({ error: '账号不存在' })
        return
      }
      if (directory.managed(account.id)?.revision !== managed?.revision) {
        db.exec('ROLLBACK')
        res.status(409).json({ error: '目录成员已更新，请刷新后重试' })
        return
      }
      if (account.role === 'customer' && data.role !== undefined) {
        db.exec('ROLLBACK')
        res.status(409).json({ error: '客户账户不能改为员工角色，请另建员工账户' })
        return
      }
      const nextRole = data.role ?? account.role
      const enabled = data.enabled ?? Boolean(account.enabled)
      if (
        account.role === 'admin' &&
        account.enabled &&
        (nextRole !== 'admin' || !enabled) &&
        !db.prepare("SELECT 1 FROM accounts WHERE role='admin' AND enabled=1 AND id<>?").get(account.id)
      ) {
        db.exec('ROLLBACK')
        res.status(409).json({ error: '至少保留一位已启用的管理员' })
        return
      }
      db.prepare('UPDATE accounts SET role=?,enabled=?,salt=?,digest=? WHERE id=?').run(
        nextRole,
        Number(enabled),
        digest ? salt : account.salt,
        digest ?? account.digest,
        account.id,
      )
      revoke = !!digest || data.enabled === false || nextRole !== account.role
      if (revoke) clearAccount.run(account.id)
      if (managed) directory.passwordReset(identify(req)!.id, account.id)
      updated = managed
        ? (db.prepare(listing + ' WHERE a.id=?').get(account.id) as Account)
        : { ...account, role: nextRole, enabled: Number(enabled) }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    if (revoke) notifyRevoked(updated.id)
    if (managed) directory.flushAudit()
    if (digest && updated.name === 'admin' && existsSync(initial)) unlinkSync(initial)
    res.json(details(updated))
  })
  prune.run(Date.now())
  const expiry = setInterval(() => prune.run(Date.now()), 3600000).unref()
  return {
    router,
    scim: directory.scim,
    flushAudit: directory.flushAudit,
    identify,
    sessionGuard,
    onRevoke,
    staff: () => staff.all() as User[],
    count: () => Number(db.prepare('SELECT COUNT(*) AS n FROM accounts').get()!.n),
    revokeAll() {
      db.exec('DELETE FROM logins')
      for (const id of Array.from(subscriptions.keys())) notifyRevoked(id)
    },
    close() {
      closed = true
      subscriptions.clear()
      clearInterval(expiry)
      db.close()
    },
  }
}
