// Single authority for SIM device ownership. Only this service opens the file.
// Call contents, device credentials and telephone numbers never reach this API.
import { timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import express from 'express'

const ticket = z.string().regex(/^[a-f0-9]{64}$/)
const key = {
  tenant: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  device: z.string().regex(/^[a-z0-9-]{1,40}$/),
  holder: z.uuid(),
}
const lease = { ...key, epoch: z.int().positive() }
const request = z.discriminatedUnion('op', [
  z.strictObject({ ...key, op: z.literal('claim'), proof: ticket.optional(), replace: ticket.optional() }),
  z.strictObject({ ...lease, op: z.literal('reserve'), call: z.uuid() }),
  z.strictObject({ ...lease, op: z.literal('connect'), call: z.uuid(), ticket }),
  z.strictObject({ ...lease, op: z.literal('renew') }),
  z.strictObject({ ...lease, op: z.literal('clear'), call: z.uuid() }),
  z.strictObject({ ...lease, op: z.literal('release'), keep: z.boolean() }),
])
export type LeaseRequest = z.infer<typeof request>
type Row = {
  epoch: number
  holder: string
  until: number
  call: string | null
  ticket: string | null
  started: number | null
}

export function simRegistry(
  path: string,
  secret: string,
  { now = Date.now, ttl = 6000, cooldown = 3000, recovery = 20000 } = {},
) {
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(secret)) throw Error('SIM 租约密钥无效')
  const expected = Buffer.from('Bearer ' + secret)
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA busy_timeout=500;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS sim_leases (
      id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, holder TEXT NOT NULL, until INTEGER NOT NULL,
      call TEXT, ticket TEXT, started INTEGER
    ) STRICT`)
  const read = db.prepare('SELECT * FROM sim_leases WHERE id=?')
  const put = db.prepare('INSERT OR REPLACE INTO sim_leases VALUES (?,?,?,?,?,?,?)')

  function change(msg: LeaseRequest) {
    const id = msg.tenant + '/' + msg.device
    const time = now()
    const row = read.get(id) as Row | undefined
    let resumed: { call: string; elapsedMs: number } | undefined
    if (msg.op === 'claim') {
      if (row && row.until > time) return
      if (msg.proof || msg.replace) {
        // A ticket is consumed on acquisition. An old owner cannot renew or
        // clear the next generation, even after a delayed network response.
        if (
          !row?.call ||
          !row.ticket ||
          row.started == null ||
          row.ticket !== msg.proof ||
          !msg.replace ||
          msg.replace === msg.proof ||
          time >= row.until + recovery ||
          time - row.started >= 30 * 60000
        )
          return
        resumed = { call: row.call, elapsedMs: time - row.started }
      } else if (row?.call && time < row.until + (row.ticket ? recovery : cooldown)) return
      const epoch = (row?.epoch ?? 0) + 1
      put.run(
        id,
        epoch,
        msg.holder,
        time + ttl,
        resumed?.call ?? null,
        msg.replace ?? null,
        resumed ? row!.started : null,
      )
      return { epoch, ttl, resumed }
    }
    if (!row || row.holder !== msg.holder || row.epoch !== msg.epoch || row.until <= time) return
    row.until = time + ttl
    switch (msg.op) {
      case 'reserve':
        if (row.call) return
        row.call = msg.call
        break
      case 'connect':
        if (row.call !== msg.call || row.started !== null) return
        row.ticket = msg.ticket
        row.started = time
        break
      case 'clear':
        if (row.call !== msg.call) return
        row.call = row.ticket = row.started = null
        break
      case 'release':
        row.holder = ''
        row.until = time
        if (!msg.keep) row.ticket = null
        break
    }
    put.run(id, row.epoch, row.holder, row.until, row.call, row.ticket, row.started)
    return { epoch: row.epoch, ttl }
  }

  const app = express()
  app.disable('x-powered-by')
  app.post(
    '/v1/lease',
    (req, res, next) => {
      const supplied = Buffer.from(req.headers.authorization ?? '')
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
        return res.sendStatus(401)
      next()
    },
    express.json({ limit: 2048, inflate: false }),
    (req, res) => {
      const parsed = request.safeParse(req.body)
      if (!parsed.success) return res.sendStatus(400)
      db.exec('BEGIN IMMEDIATE')
      try {
        const ack = change(parsed.data)
        db.exec('COMMIT')
        if (!ack) return res.sendStatus(409)
        res.set('Cache-Control', 'no-store').json(ack)
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK')
      }
    },
  )
  // Do not send parser traces or database errors to clients or process logs.
  app.use(((_err, _req, res, _next) => res.sendStatus(503)) as express.ErrorRequestHandler)
  return { app, close: () => db.close() }
}
