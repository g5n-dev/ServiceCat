import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Router } from 'express'
import { z } from 'zod'
import {
  deliveryEvents,
  type DeliveryLog,
  type DeliveryState,
  type DeliveryRule,
} from '../missionDelivery.ts'
import type { User } from './auth.ts'
import { MissionCardError, sendMissionCard, validateTarget, type CardTarget } from './missionCards.ts'

export type DeliveryVault = {
  encrypt: (value: string, scope: string) => string
  decrypt: (value: string, scope: string) => string
}
const version = z.int().nonnegative()
const byId = z.object({ id: z.uuid(), version }).strict()
const saveInput = z
  .object({
    version,
    rule: z
      .object({
        id: z.uuid().optional(),
        name: z.string().trim().min(1).max(40),
        provider: z.enum(['feishu', 'wecom']),
        enabled: z.boolean(),
        origin: z.string().trim().max(512),
        events: z.array(z.enum(deliveryEvents)).max(deliveryEvents.length),
        reviewerIds: z.array(z.uuid()).max(100),
        reminderMinutes: z.int().min(1).max(10080),
        note: z.string().trim().max(120),
        webhook: z.string().trim().max(2048).optional(),
        secret: z.string().trim().max(256).optional(),
      })
      .strict(),
  })
  .strict()
const generic = '机器人发送失败，请检查配置'
const interrupted = '发送中断，结果未知，请核对后重试'
function conflict(message: string): never {
  throw Object.assign(new Error(message), { status: 409 })
}
function origin(text: string) {
  try {
    const url = new URL(text)
    if (
      /^https:\/\/[^/?#\\\s@]+\/?$/i.test(text) &&
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      url.pathname === '/'
    )
      return url.origin
  } catch {
    /* Invalid or relative URL. */
  }
  throw Error('请填写 HTTPS 站点根地址')
}
type OutboxRow = DeliveryLog & { quantity: number }
type RuleRow = { doc: string; encrypted: string }
const parse = (row: RuleRow): DeliveryRule => JSON.parse(row.doc)
const matches = (rule: DeliveryRule, owners: string[]) =>
  !rule.reviewerIds.length || owners.some((id) => rule.reviewerIds.includes(id))

// Each workspace already owns a single challenges.sqlite writer. A mission and
// its notifications are committed together. No network operation runs in SQL.
export function missionDelivery(
  db: DatabaseSync,
  tenantId: string,
  vault: DeliveryVault,
  staff: () => User[],
  changed: () => void,
  transport?: typeof fetch,
) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS delivery_meta(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL) STRICT;
    INSERT OR IGNORE INTO delivery_meta VALUES(1,0);
    CREATE TABLE IF NOT EXISTS delivery_rules(
      id TEXT PRIMARY KEY,doc TEXT NOT NULL CHECK(json_valid(doc) AND length(doc)<=8192),
      encrypted TEXT NOT NULL CHECK(length(encrypted)<=20000)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS delivery_links(
      missionId TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      ruleId TEXT NOT NULL REFERENCES delivery_rules(id) ON DELETE CASCADE,
      PRIMARY KEY(missionId,ruleId)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS delivery_outbox(
      id TEXT PRIMARY KEY,ruleId TEXT NOT NULL,missionId TEXT NOT NULL,
      event TEXT NOT NULL CHECK(event IN ('assigned','reassigned','reminder','completed','disputed','test')),
      quantity INTEGER NOT NULL,status TEXT NOT NULL CHECK(status IN ('pending','sending','sent','failed','cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0,dueAt INTEGER NOT NULL,error TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS delivery_due ON delivery_outbox(status,dueAt);
    CREATE INDEX IF NOT EXISTS delivery_mission ON delivery_outbox(missionId,ruleId,event);
    CREATE INDEX IF NOT EXISTS delivery_destination ON delivery_outbox(ruleId,status);
  `)
  // A crash after the provider acknowledged a request cannot be distinguished
  // from a lost response. Only a person can authorize that retry.
  db.prepare("UPDATE delivery_outbox SET status='failed',error=? WHERE status='sending'").run(interrupted)
  const all = db.prepare('SELECT doc FROM delivery_rules ORDER BY rowid DESC')
  const linked = db.prepare(
    'SELECT doc FROM delivery_rules r JOIN delivery_links l ON l.ruleId=r.id WHERE l.missionId=?',
  )
  const getRule = db.prepare('SELECT doc,encrypted FROM delivery_rules WHERE id=?')
  const getLog = db.prepare('SELECT * FROM delivery_outbox WHERE id=?')
  const logs = db.prepare(
    'SELECT id,ruleId,missionId,event,status,attempts,dueAt,error FROM delivery_outbox ORDER BY rowid DESC LIMIT 100',
  )
  const getVersion = db.prepare('SELECT version FROM delivery_meta')
  const revision = () => Number(getVersion.get()!.version)
  function checkVersion(v: number) {
    if (v !== revision()) conflict('通知配置已更新，请刷新后再试')
  }
  const read = (id: string) => {
    const row = getRule.get(id) as RuleRow | undefined
    if (!row) conflict('通知规则不存在')
    return row
  }
  function state(): DeliveryState {
    return {
      version: revision(),
      rules: (all.all() as RuleRow[]).map(parse),
      logs: (logs.all() as DeliveryLog[]).map((row) => ({ ...row, error: row.error || undefined })),
    }
  }
  const scope = (id: string) => 'challenge-card:' + tenantId + ':' + id
  function target(row: RuleRow, id: string): CardTarget {
    try {
      return JSON.parse(vault.decrypt(row.encrypted, scope(id)))
    } catch {
      throw Error('机器人凭据不可用，请重新配置')
    }
  }
  const pending = db.prepare(
    "SELECT * FROM delivery_outbox WHERE status='pending' ORDER BY dueAt,rowid LIMIT 1",
  )
  const cancel = db.prepare(
    "UPDATE delivery_outbox SET status='cancelled',error=NULL WHERE id=? AND status IN ('pending','sending','failed')",
  )
  const push = db.prepare(
    "INSERT INTO delivery_outbox(id,ruleId,missionId,event,quantity,status,dueAt) VALUES(?,?,?,?,?,'pending',?)",
  )
  const rows = db.prepare('SELECT COUNT(*) n FROM delivery_outbox')
  const prune = db.prepare(`DELETE FROM delivery_outbox WHERE rowid IN
    (SELECT rowid FROM delivery_outbox WHERE status IN ('sent','failed','cancelled')
      ORDER BY status='failed',rowid LIMIT 500)`)
  function enqueue(rule: DeliveryRule, missionId: string, event: DeliveryLog['event'], count: number) {
    if (!count || (event !== 'test' && (!rule.enabled || !rule.events.includes(event)))) return
    if (Number(rows.get()!.n) >= 20000 && !prune.run().changes) conflict('通知队列已满，请稍后重试')
    const delay = event === 'reminder' ? rule.reminderMinutes * 60000 : 0
    push.run(randomUUID(), rule.id, missionId, event, count, Date.now() + delay)
  }
  // Each question counts at most once even with two matching reviewers.
  const countQuery = db.prepare(`SELECT count(distinct q.id) n FROM questions q
    JOIN assignments a ON q.id=a.itemId WHERE q.missionId=? AND (? OR a.vote IS NULL)
    AND (? OR a.owner IN (SELECT value FROM json_each(?)))`)
  function count(rule: DeliveryRule, id: string, remaining = false) {
    return Number(
      countQuery.get(
        id,
        Number(!remaining),
        Number(!rule.reviewerIds.length),
        JSON.stringify(rule.reviewerIds),
      )!.n,
    )
  }
  const outstanding = db.prepare('SELECT 1 FROM questions WHERE missionId=? AND result IS NULL LIMIT 1')
  const stop = db.prepare(
    "UPDATE delivery_outbox SET status='cancelled',error=NULL WHERE missionId=? AND status IN ('pending','sending','failed') AND event<>'completed'",
  )
  const terminated = (id: string) => stop.run(id)
  function assigned(id: string, selected?: string[], base?: number) {
    if (base !== undefined) checkVersion(base)
    const enabled = (all.all() as RuleRow[])
      .map(parse)
      .filter((r) => r.enabled && (!selected || selected.includes(r.id)))
    if (selected && selected.length !== enabled.length) conflict('所选通知规则已停用或不存在')
    for (const rule of enabled) {
      // Freeze membership at dispatch, including rules that might only match
      // after a handoff. New robots cannot see historic challenges.
      db.prepare('INSERT INTO delivery_links VALUES(?,?)').run(id, rule.id)
      const n = count(rule, id)
      enqueue(rule, id, 'assigned', n)
      enqueue(rule, id, 'reminder', n)
    }
  }
  const linkedRules = (id: string) => (linked.all(id) as RuleRow[]).map(parse).filter((r) => r.enabled)
  function reviewed(id: string, dispute?: string[]) {
    const rules = linkedRules(id)
    if (!rules.length) return
    if (dispute) {
      for (const rule of rules) if (matches(rule, dispute)) enqueue(rule, id, 'disputed', 1)
    } else if (!outstanding.get(id)) {
      terminated(id)
      for (const rule of rules) enqueue(rule, id, 'completed', count(rule, id))
    }
  }
  const activeReminder = db.prepare(`SELECT id FROM delivery_outbox WHERE missionId=? AND ruleId=?
    AND event='reminder' AND status IN ('pending','sending','failed')`)
  const supersede = db.prepare(`UPDATE delivery_outbox SET status='cancelled'
    WHERE missionId=? AND ruleId=? AND event IN ('assigned','reassigned','reminder')
    AND status IN ('pending','sending','failed')`)
  function reassigned(id: string, to: string, quantity: number) {
    for (const rule of linkedRules(id)) {
      const recipient = matches(rule, [to])
      const n = count(rule, id, true)
      // A retry for the previous group must not notify reviewers who no
      // longer have access to the challenge.
      if (!n) {
        supersede.run(id, rule.id)
        continue
      }
      if (recipient) enqueue(rule, id, 'reassigned', quantity)
      const prior = activeReminder.get(id, rule.id)
      if (!prior && recipient) enqueue(rule, id, 'reminder', n)
    }
  }

  let timer: NodeJS.Timeout | undefined
  let flight: { id: string; controller: AbortController } | undefined
  let closed = false
  function wake() {
    if (closed) return
    if (flight) {
      if (getLog.get(flight.id)?.status !== 'sending') flight.controller.abort()
      return
    }
    clearTimeout(timer)
    const row = pending.get()
    if (row || receipt)
      timer = setTimeout(
        () => void pump(),
        receipt ? 0 : Math.max(0, Number(row!.dueAt) - Date.now()),
      ).unref()
  }
  const mission = db.prepare('SELECT title,closed FROM missions WHERE id=?')
  const start = db.prepare(
    "UPDATE delivery_outbox SET status='sending',attempts=attempts+1 WHERE id=? AND status='pending'",
  )
  const finish = db.prepare("UPDATE delivery_outbox SET status=?,error=? WHERE id=? AND status='sending'")
  let receipt: { id: string; error: string | null } | undefined
  function flushReceipt() {
    if (!receipt || closed) return
    finish.run(receipt.error ? 'failed' : 'sent', receipt.error, receipt.id)
    receipt = undefined
  }
  async function deliver(job: OutboxRow) {
    const row = read(job.ruleId)
    const rule = parse(row)
    const test = job.event === 'test'
    const source = test ? undefined : mission.get(job.missionId)
    const quantity = job.event === 'reminder' ? count(rule, job.missionId, true) : job.quantity
    if (
      job.event !== 'test' &&
      (!source ||
        !rule.enabled ||
        !rule.events.includes(job.event) ||
        !quantity ||
        (job.event !== 'completed' && (source.closed || !outstanding.get(job.missionId))))
    ) {
      cancel.run(job.id)
      return
    }
    if (!start.run(job.id).changes) return
    const controller = new AbortController()
    flight = { id: job.id, controller }
    const url =
      rule.origin +
      (tenantId === 'default' ? '' : '/t/' + tenantId) +
      '/studio#quality' +
      (test ? '' : '/' + job.missionId) +
      '?tab=challenges'
    let error: string | null = null
    try {
      await sendMissionCard(
        target(row, job.ruleId),
        {
          title: test ? '评测挑战通知测试' : String(source!.title),
          count: quantity,
          note: rule.note,
          event: job.event,
          url,
        },
        AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        transport,
      )
    } catch (e) {
      error = e instanceof MissionCardError ? e.message : generic
    }
    if (!closed) {
      receipt = { id: job.id, error }
      flushReceipt()
    }
  }
  async function pump() {
    if (closed || flight) return
    try {
      // Retry a failed SQLite acknowledgement without a second HTTP call.
      flushReceipt()
      const job = pending.get() as OutboxRow | undefined
      if (job && job.dueAt <= Date.now()) await deliver(job)
      if (!closed) changed()
    } catch {
      // Never re-send on an uncertain database result or spin on a busy file.
      if (!closed) timer = setTimeout(() => void pump(), 5000).unref()
      return
    } finally {
      flight = undefined
    }
    wake()
  }
  function close() {
    closed = true
    clearTimeout(timer)
    flight?.controller.abort()
  }
  wake()

  const router = Router()
  router.use((_req, res, next) => {
    const role = res.locals.user?.role
    if (role !== 'admin' && role !== 'operator') res.status(403).json({ error: '没有此操作的权限' })
    else next()
  })
  router.get('/', (_req, res) => res.json(state()))
  function update(stage: () => void, config = false) {
    db.exec('BEGIN IMMEDIATE')
    try {
      stage()
      if (config) db.exec('UPDATE delivery_meta SET version=version+1')
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    wake()
    changed()
    return state()
  }
  function admin(user: User) {
    if (user.role !== 'admin')
      throw Object.assign(new Error('仅管理员能管理机器人凭据和测试发送'), { status: 403 })
  }
  function invalidate(id: string, detach: boolean) {
    db.prepare(
      "UPDATE delivery_outbox SET status='cancelled',error=NULL WHERE ruleId=? AND status IN ('pending','sending','failed')",
    ).run(id)
    if (detach) db.prepare('DELETE FROM delivery_links WHERE ruleId=?').run(id)
  }
  router.post('/save', (req, res) => {
    const { rule: input, version } = saveInput.parse(req.body)
    const { webhook, secret, ...rest } = input
    res.json(
      update(() => {
        checkVersion(version)
        const id = input.id || randomUUID()
        const row = input.id ? read(id) : undefined
        const prior = row && parse(row)
        const site = origin(rest.origin)
        const restricted =
          !prior ||
          webhook !== undefined ||
          secret !== undefined ||
          site !== prior.origin ||
          prior.provider !== input.provider
        if (restricted) admin(res.locals.user)
        if (!prior && all.all().length >= 8) conflict('最多配置 8 条通知规则')
        if ((input.enabled && !input.events.length) || new Set(input.events).size !== input.events.length)
          throw Error('请选择通知事件')
        const allowed = new Set(staff().map((s) => s.id))
        if (
          new Set(input.reviewerIds).size !== input.reviewerIds.length ||
          input.reviewerIds.some((x) => !allowed.has(x))
        )
          throw Error('请选择有效且不重复的评审')
        const current = row && target(row, id)
        const destination: CardTarget = {
          provider: input.provider,
          webhook: webhook ?? current?.webhook ?? '',
          secret: (secret ?? current?.secret) || undefined,
        }
        if (!destination.webhook) throw Error('请填写机器人地址')
        validateTarget(destination)
        const token = destination.webhook.split(/[\/=]/).at(-1)!
        if (
          [input.name, input.note, site].some(
            (text) =>
              text.includes(token) ||
              (destination.secret && text.includes(destination.secret)) ||
              /(?:open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=)/i.test(
                text,
              ),
          )
        )
          throw Error('评测卡片内容无效')
        const rule: DeliveryRule = { ...rest, id, origin: site, signed: !!destination.secret }
        invalidate(
          id,
          !rule.enabled ||
            restricted ||
            JSON.stringify(prior?.reviewerIds) !== JSON.stringify(rule.reviewerIds),
        )
        db.prepare(
          `INSERT INTO delivery_rules(id,doc,encrypted) VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET doc=excluded.doc,encrypted=excluded.encrypted`,
        ).run(id, JSON.stringify(rule), vault.encrypt(JSON.stringify(destination), scope(id)))
      }, true),
    )
  })
  router.post('/delete', (req, res) => {
    admin(res.locals.user)
    const { id, version } = byId.parse(req.body)
    res.json(
      update(() => {
        checkVersion(version)
        read(id)
        invalidate(id, true)
        db.prepare('DELETE FROM delivery_rules WHERE id=?').run(id)
      }, true),
    )
  })
  router.post('/test', (req, res) => {
    admin(res.locals.user)
    const { id, version } = byId.parse(req.body)
    res.json(
      update(() => {
        checkVersion(version)
        enqueue(parse(read(id)), '', 'test', 1)
      }),
    )
  })
  router.post('/retry', (req, res) => {
    const { id } = z.object({ id: z.uuid() }).strict().parse(req.body)
    res.json(
      update(() => {
        const job = getLog.get(id)
        if (job?.status !== 'failed') conflict('仅可重试发送失败的通知')
        if (job.event === 'test') admin(res.locals.user)
        db.prepare("UPDATE delivery_outbox SET status='pending',error=NULL,dueAt=? WHERE id=?").run(
          Date.now(),
          id,
        )
      }),
    )
  })
  return { router, wake, close, assigned, reassigned, reviewed, terminated }
}
