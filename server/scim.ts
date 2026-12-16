import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Router, json, type Request, type Response, type ErrorRequestHandler } from 'express'
import { z } from 'zod'
import { auditOutbox, type AuditSink } from './auditOutbox.ts'
import type { User } from '../workspaceContracts.ts'

const core = 'urn:ietf:params:scim:schemas:core:2.0:'
const message = 'urn:ietf:params:scim:api:messages:2.0:'
const userSchema = core + 'User'
const media = 'application/scim+json'
const maximumMembers = 10000
const maximumPage = 100
const configure = z.strictObject({
  version: z.number().int().nonnegative(),
  action: z.enum(['rotate', 'disable']),
  role: z.enum(['agent', 'operator']),
})
type Config = { version: number; role: 'agent' | 'operator'; hash: string | null; last_sync: number | null }
type Member = {
  id: string
  name: string
  enabled: number
  display_name: string | null
  external_id: string | null
  created: number
  modified: number
  revision: number
}
export type DirectoryAudit = AuditSink
type Dependencies = {
  identify: (req: Request) => User | undefined
  userName: z.ZodType<string>
  revoked: (userId: string) => void
  audit?: DirectoryAudit
}

const label = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u)
const schemas = z.tuple([z.literal(userSchema)]).optional()
const patch = z.strictObject({
  schemas: z.tuple([z.literal(message + 'PatchOp')]).optional(),
  Operations: z
    .array(
      z.strictObject({
        op: z
          .string()
          .toLowerCase()
          .pipe(z.enum(['add', 'replace', 'remove'])),
        path: z.string().max(128).optional(),
        value: z.unknown().optional(),
      }),
    )
    .min(1)
    .max(16),
})
const query = z.strictObject({
  filter: z.string().max(512).optional(),
  startIndex: z
    .string()
    .regex(/^\d{1,9}$/)
    .transform(Number)
    .optional(),
  count: z
    .string()
    .regex(/^\d{1,9}$/)
    .transform(Number)
    .optional(),
})
function attribute(path: string) {
  const input = path.toLowerCase()
  const prefix = userSchema.toLowerCase() + ':'
  const field = input.startsWith(prefix) ? input.slice(prefix.length) : input
  if (field === 'username') return 'userName'
  if (field === 'displayname') return 'displayName'
  if (field === 'active') return 'active'
  throw new Problem(400, '只能更新 userName、displayName 和 active', 'invalidPath')
}
function patchFields(input: unknown) {
  const fields: Record<string, unknown> = {}
  function set(path: string, value: unknown) {
    const key = attribute(path)
    if (key === 'active') fields.active = z.boolean().parse(value)
    else if (key === 'displayName') fields.displayName = label.parse(value)
    else fields.userName = z.string().min(1).max(64).parse(value)
  }
  for (const item of patch.parse(input).Operations) {
    if (item.op === 'remove') {
      if (!item.path || attribute(item.path) !== 'displayName')
        throw new Problem(400, '只能移除 displayName', 'mutability')
      fields.displayName = null
    } else if (item.path !== undefined) set(item.path, item.value)
    else {
      const pairs = Object.entries(z.record(z.string(), z.unknown()).parse(item.value))
      if (!pairs.length) throw new Problem(400, '缺少更新字段', 'invalidValue')
      for (const [key, value] of pairs) set(key, value)
    }
  }
  return fields
}

class Problem extends Error {
  status: number
  kind?: string
  constructor(status: number, detail: string, kind?: string) {
    super(detail)
    this.status = status
    this.kind = kind
  }
}
const digest = (token: string) => createHash('sha256').update(token).digest()
const tag = (m: Member) => 'W/"' + m.revision + '"'
function resource(base: string, m: Member) {
  return {
    schemas: [userSchema],
    id: m.id,
    userName: m.name,
    active: !!m.enabled,
    displayName: m.display_name ?? undefined,
    externalId: m.external_id ?? undefined,
    meta: {
      resourceType: 'User',
      created: new Date(m.created).toISOString(),
      lastModified: new Date(m.modified).toISOString(),
      location: base + '/Users/' + m.id,
      version: tag(m),
    },
  }
}

// Provisioning and credentials share one tenant-local transaction. The mapping
// survives deprovisioning so a retired login cannot become a local employee.
export function createDirectory(db: DatabaseSync, deps: Dependencies) {
  db.exec(`CREATE TABLE IF NOT EXISTS directory_settings (
    id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL DEFAULT 0,
    role TEXT NOT NULL DEFAULT 'agent' CHECK(role IN ('agent','operator')), hash TEXT, last_sync INTEGER
  );
  INSERT OR IGNORE INTO directory_settings(id) VALUES(1);
  CREATE TABLE IF NOT EXISTS directory_members (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id), external_id TEXT UNIQUE, display_name TEXT,
    revision INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, modified INTEGER NOT NULL,
    removed INTEGER NOT NULL DEFAULT 0 CHECK(removed IN (0,1))
  );
  CREATE TABLE IF NOT EXISTS directory_audit (
    at INTEGER NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, subject TEXT NOT NULL
  );`)
  const user = z.strictObject({
    schemas,
    userName: deps.userName,
    externalId: label.optional(),
    displayName: label.optional(),
    active: z.boolean().optional(),
  })
  const changed = user
    .omit({ schemas: true, externalId: true })
    .partial()
    .extend({ displayName: label.nullable().optional() })
  const getConfig = () => db.prepare('SELECT * FROM directory_settings WHERE id=1').get() as Config
  function status() {
    const current = getConfig()
    const count = Number(db.prepare('SELECT count(*) AS n FROM directory_members WHERE removed=0').get()!.n)
    return {
      version: current.version,
      enabled: !!current.hash,
      role: current.role,
      count,
      lastSync: current.last_sync ?? undefined,
    }
  }
  const outbox = deps.audit && auditOutbox(db, deps.audit)
  function audit(action: string, actor: string, subject: string, extra: Record<string, unknown> = {}) {
    db.prepare('INSERT INTO directory_audit(at,action,actor,subject) VALUES(?,?,?,?)').run(
      Date.now(),
      action,
      actor,
      subject,
    )
    db.exec('DELETE FROM directory_audit WHERE rowid<=last_insert_rowid()-1000')
    outbox?.enqueue('config.directory.' + action, { operator: actor, subject, ...extra })
  }
  const clearAccount = db.prepare('DELETE FROM logins WHERE account_id=?')
  function transaction<T>(apply: (revoke: (id: string) => void) => T) {
    const ids = new Set<string>()
    const revoke = (id: string) => {
      clearAccount.run(id)
      ids.add(id)
    }
    db.exec('BEGIN IMMEDIATE')
    let value: T
    try {
      value = apply(revoke)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    for (const id of ids) deps.revoked(id)
    outbox?.flush()
    return value
  }
  const admin = Router()
  admin.use((req, res, next) => {
    if (/\/api\/client\//i.test(req.baseUrl)) return res.status(404).json({ error: '接口不存在' })
    const current = deps.identify(req)
    if (current?.role !== 'admin')
      return res.status(current ? 403 : 401).json({ error: '仅管理员可以配置员工目录' })
    res.locals.operator = current.id
    next()
  })
  admin.get('/', (_req, res) => res.json(status()))
  admin.post('/', (req, res) => {
    const input = configure.parse(req.body)
    const result = transaction((revoke) => {
      const current = getConfig()
      if (input.version !== current.version) return
      const token = input.action === 'rotate' ? randomBytes(32).toString('base64url') : undefined
      const role = token ? input.role : current.role
      let affected = 0
      if (role !== current.role) {
        const ids = db
          .prepare(
            `SELECT d.account_id FROM directory_members d JOIN accounts a ON a.id=d.account_id
          WHERE d.removed=0 AND a.role IN ('agent','operator') AND a.role<>?`,
          )
          .all(role)
        for (const { account_id } of ids) revoke(String(account_id))
        affected = ids.length
        db.prepare(
          `UPDATE accounts SET role=? WHERE role IN ('agent','operator') AND id IN
          (SELECT account_id FROM directory_members WHERE removed=0)`,
        ).run(role)
        db.prepare('UPDATE directory_members SET modified=?,revision=revision+1 WHERE removed=0').run(
          Date.now(),
        )
      }
      db.prepare('UPDATE directory_settings SET version=version+1,hash=?,role=? WHERE id=1').run(
        token ? digest(token).toString('hex') : null,
        role,
      )
      audit(input.action, res.locals.operator, role, { affected })
      return { ...status(), token }
    })
    if (!result) return res.status(409).json({ error: '目录配置已更新，请刷新后重试' })
    res.json(result)
  })

  const scim = Router()
  function authorize(req: Request) {
    const token = /^Bearer ([\w-]{43})$/i.exec(req.get('authorization') ?? '')?.[1]
    const config = getConfig()
    if (!token || !config.hash || !timingSafeEqual(digest(token), Buffer.from(config.hash, 'hex')))
      throw new Problem(401, '目录凭证无效或已停用')
    return config
  }
  scim.use((req, res, next) => {
    res.type(media)
    if (/\/api\/client\//i.test(req.baseUrl)) throw new Problem(404, '接口不存在')
    authorize(req)
    res.locals.base = req.protocol + '://' + req.get('host') + req.baseUrl
    next()
  })
  scim.use(json({ limit: '16kb', type: ['application/json', media] }))
  scim.get('/ServiceProviderConfig', (_req, res) =>
    res.json({
      schemas: [core + 'ServiceProviderConfig'],
      patch: { supported: true },
      filter: { supported: true, maxResults: maximumPage },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: true },
      authenticationSchemes: [
        { type: 'oauthbearertoken', name: 'Bearer', description: 'Tenant directory token', primary: true },
      ],
    }),
  )
  const from = ` FROM directory_members d JOIN accounts a ON a.id=d.account_id
    WHERE d.removed=0 AND a.role IN ('agent','operator')`
  const select =
    'SELECT a.id,a.name,a.enabled,d.display_name,d.external_id,d.created,d.modified,d.revision' + from
  function find(id: string) {
    const member = db.prepare(select + ' AND a.id=?').get(id) as Member | undefined
    if (!member) throw new Problem(404, '目录成员不存在')
    return member
  }
  function send(res: Response, m: Member, code = 200) {
    const body = resource(res.locals.base, m)
    res.status(code).set('Location', body.meta.location).set('ETag', body.meta.version).json(body)
  }
  scim.get('/Users', (req, res) => {
    const params = query.parse(req.query)
    const startIndex = Math.max(1, params.startIndex ?? 1)
    const limit = Math.min(params.count ?? maximumPage, maximumPage)
    let condition = ''
    const values: string[] = []
    if (params.filter !== undefined) {
      const match = /^\s*(userName|externalId)\s+eq\s+("(?:[^"\\]|\\.)*")\s*$/i.exec(params.filter)
      if (!match) throw new Problem(400, '仅支持 userName 或 externalId 的 eq 筛选', 'invalidFilter')
      const value: unknown = JSON.parse(match[2])
      if (match[1].toLowerCase() === 'username') {
        condition = ' AND a.normalized=?'
        values.push(deps.userName.parse(value).toLowerCase())
      } else {
        condition = ' AND d.external_id=?'
        values.push(label.parse(value))
      }
    }
    const totalResults = Number(db.prepare('SELECT count(*) AS n' + from + condition).get(...values)!.n)
    const rows = db
      .prepare(select + condition + ' ORDER BY d.rowid LIMIT ? OFFSET ?')
      .all(...values, limit, startIndex - 1) as Member[]
    res.json({
      schemas: [message + 'ListResponse'],
      totalResults,
      startIndex,
      itemsPerPage: rows.length,
      Resources: rows.map((row) => resource(res.locals.base, row)),
    })
  })
  scim.get('/Users/:id', (req, res) => send(res, find(req.params.id)))
  function unique(name: string, externalId: string | undefined, id = '') {
    if (
      db.prepare('SELECT 1 FROM accounts WHERE normalized=? AND id<>?').get(name.toLowerCase(), id) ||
      (externalId &&
        db
          .prepare('SELECT 1 FROM directory_members WHERE external_id=? AND account_id<>?')
          .get(externalId, id))
    )
      throw new Problem(409, '用户名或外部标识已被占用', 'uniqueness')
  }
  function synced(at: number) {
    db.prepare('UPDATE directory_settings SET last_sync=? WHERE id=1').run(at)
  }
  scim.post('/Users', (req, res) => {
    const member = transaction(() => {
      // Recheck after reading the request body in case the token was rotated.
      const config = authorize(req)
      const item = user.parse(req.body)
      unique(item.userName, item.externalId)
      if (Number(db.prepare('SELECT count(*) AS n FROM directory_members').get()!.n) >= maximumMembers)
        throw new Problem(409, '目录账户已达容量上限')
      const id = randomUUID(),
        now = Date.now()
      // No password exists until a local administrator assigns one.
      db.prepare(
        'INSERT INTO accounts(id,name,normalized,role,enabled,salt,digest) VALUES(?,?,?,?,?,?,?)',
      ).run(
        id,
        item.userName,
        item.userName.toLowerCase(),
        config.role,
        Number(item.active ?? true),
        randomBytes(16).toString('hex'),
        randomBytes(64).toString('hex'),
      )
      db.prepare(
        'INSERT INTO directory_members(account_id,external_id,display_name,created,modified) VALUES(?,?,?,?,?)',
      ).run(id, item.externalId ?? null, item.displayName ?? null, now, now)
      synced(now)
      audit('created', 'SCIM', id, { role: config.role, enabled: item.active ?? true })
      return find(id)
    })
    send(res, member, 201)
  })
  function update(req: Request, res: Response) {
    const updated = transaction((revoke) => {
      authorize(req)
      const prev = find(String(req.params.id))
      const expect = req.get('if-match')
      if (expect !== undefined && expect !== '*' && expect !== tag(prev))
        throw new Problem(412, '成员信息已更新')
      const now = Date.now()
      synced(now)
      if (req.method === 'DELETE') {
        db.prepare('UPDATE accounts SET enabled=0 WHERE id=?').run(prev.id)
        db.prepare(
          'UPDATE directory_members SET removed=1,modified=?,revision=revision+1 WHERE account_id=?',
        ).run(now, prev.id)
        revoke(prev.id)
        audit('removed', 'SCIM', prev.id)
        return
      }
      let item
      if (req.method === 'PATCH') item = changed.parse(patchFields(req.body))
      else {
        const next = user.parse(req.body)
        if (next.externalId !== undefined && next.externalId !== prev.external_id)
          throw new Problem(400, 'externalId 创建后不可更换', 'mutability')
        item = { ...next, displayName: next.displayName ?? null }
      }
      const name = item.userName ?? prev.name
      const display = item.displayName === undefined ? prev.display_name : item.displayName
      const enabled = Number(item.active ?? !!prev.enabled)
      if (name === prev.name && display === prev.display_name && enabled === prev.enabled) return prev
      unique(name, undefined, prev.id)
      db.prepare('UPDATE accounts SET name=?,normalized=?,enabled=? WHERE id=?').run(
        name,
        name.toLowerCase(),
        enabled,
        prev.id,
      )
      db.prepare(
        'UPDATE directory_members SET display_name=?,modified=?,revision=revision+1 WHERE account_id=?',
      ).run(display, now, prev.id)
      if (!enabled || name !== prev.name) revoke(prev.id)
      audit('updated', 'SCIM', prev.id, { enabled: !!enabled, renamed: name !== prev.name })
      return find(prev.id)
    })
    if (updated) send(res, updated)
    else res.status(204).end()
  }
  scim.route('/Users/:id').patch(update).put(update).delete(update)
  scim.use(() => {
    throw new Problem(404, '不支持该目录接口')
  })
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    const problem =
      error instanceof Problem
        ? error
        : error instanceof z.ZodError
          ? new Problem(400, '请检查目录字段和数据类型', 'invalidValue')
          : error?.status === 413
            ? new Problem(413, '请求体超过 16 KiB', 'tooLarge')
            : error instanceof SyntaxError || error?.status === 400
              ? new Problem(400, 'JSON 格式不正确', 'invalidSyntax')
              : new Problem(500, '员工目录操作失败')
    if (problem.status === 401) res.set('WWW-Authenticate', 'Bearer')
    res
      .status(problem.status)
      .type(media)
      .json({
        schemas: [message + 'Error'],
        status: String(problem.status),
        detail: problem.message,
        scimType: problem.kind,
      })
  }
  scim.use(errors)
  const managed = db.prepare('SELECT revision,removed FROM directory_members WHERE account_id=?')
  return {
    admin,
    scim,
    managed: (id: string) => managed.get(id),
    flushAudit: () => outbox?.flush(),
    passwordReset: (actor: string, id: string) => audit('passwordReset', actor, id),
  }
}
