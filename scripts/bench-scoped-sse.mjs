// From an installed ServiceCat checkout, use two trusted local git revisions.
// node --import tsx scripts/bench-scoped-sse.mjs 6f83360 HEAD > results.json
// Use WORKTREE as the last argument for a candidate not yet committed.
// No wall-time ratios. All counters measure calls, delivered data or SQL row writes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const base = process.argv[2] ?? '6f8336048758f94a4771d6a4f9256815da6f81c7'
const candidate = process.argv[3] ?? 'HEAD'
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const repo = git('rev-parse', '--show-toplevel')
const root = mkdtempSync(join(tmpdir(), 'servicecat-sse-'))
const repetitions = 5,
  size = 100
const streams = [1, 8, 32]
const files = ['server/access.ts', 'server/app.ts', 'server/store.ts']
process.env.SERVICECAT_ADMIN_PASSWORD = randomUUID()
process.env.SERVICECAT_DETECT = '0'

function source(ref, name) {
  if (ref === 'WORKTREE') return { dir: repo, revision: 'WORKTREE' }
  const revision = git('rev-parse', '--verify', ref + '^{commit}')
  const dir = join(root, name)
  mkdirSync(dir)
  const archive = join(root, name + '.tar')
  execFileSync('git', ['archive', '--output', archive, revision])
  execFileSync('tar', ['-xf', archive, '-C', dir])
  symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'), 'dir')
  return { dir, revision }
}

async function subscribe(host, cookie) {
  const response = await fetch(host + '/events', { headers: { cookie }, signal: AbortSignal.timeout(20000) })
  assert.equal(response.status, 200)
  const stream = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  async function read() {
    while (!pending.includes('\n\n')) {
      const chunk = await stream.read()
      assert(!chunk.done)
      pending += chunk.value
    }
    const at = pending.indexOf('\n\n')
    const [event, data] = pending.slice(0, at).split('\n')
    pending = pending.slice(at + 2)
    return { type: event.slice(7), data: JSON.parse(data.slice(6)) }
  }
  assert.equal((await read()).type, 'snapshot')
  return { read, cancel: () => stream.cancel() }
}

function nextBatch(store, commit) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no store batch')), 5000)
    const listen = (change) => {
      clearTimeout(timer)
      store.listeners.delete(listen)
      resolve(change)
    }
    store.listeners.add(listen)
    commit()
  })
}

async function sse({ store }, host, cookie, n) {
  const subs = await Promise.all(Array.from({ length: n }, () => subscribe(host, cookie)))
  const session = store.state.sessions[0]
  const id = session.id
  const history = []
  try {
    for (let round = 0; round < repetitions; round++) {
      const label = 'probe-' + round
      let patches = 0,
        tokens = 0
      const original = JSON.stringify
      JSON.stringify = function (value, ...rest) {
        if (
          value?.events?.length === 1 &&
          value.events[0].data?.label === label &&
          Array.isArray(value?.sessions)
        )
          patches++
        if (
          Array.isArray(value) &&
          value.length === 1 &&
          value[0]?.messageId === 'm-0' &&
          value[0]?.text === label
        )
          tokens++
        return original.call(this, value, ...rest)
      }
      let delivered = 0
      try {
        store.emit('model.started', id, { label })
        store.save()
        store.stream(id, 'm-0', label)
        const received = await Promise.all(subs.map(async (s) => [await s.read(), await s.read()]))
        const [referencePatch, referenceTokens] = received[0]
        assert.equal(referencePatch.type, 'patch')
        assert.equal(referencePatch.data.events[0].data.label, label)
        assert.equal(referencePatch.data.sessions[0].id, id)
        assert.equal(referenceTokens.type, 'tokens')
        assert.deepEqual(referenceTokens.data, [{ sessionId: id, messageId: 'm-0', text: label }])
        for (const [patch, delta] of received) {
          assert.deepEqual(patch, referencePatch)
          assert.deepEqual(delta, referenceTokens)
          delivered += 2
        }
      } finally {
        JSON.stringify = original
      }
      history.push({ patchEncodes: patches, tokenEncodes: tokens, deliveredFrames: delivered })
    }
  } finally {
    await Promise.all(subs.map((s) => s.cancel()))
  }
  return { connections: n, rounds: history }
}

function counters(db) {
  db.exec('CREATE TABLE writes(tab TEXT)')
  for (const table of ['workspace', 'sessions', 'jobs', 'events']) {
    for (const operation of ['INSERT', 'UPDATE']) {
      db.exec(`CREATE TRIGGER track_${table}_${operation} AFTER ${operation} ON ${table}
               BEGIN INSERT INTO writes VALUES('${table}'); END`)
    }
  }
  return () => {
    const counts = { workspace: 0, sessions: 0, jobs: 0, events: 0 }
    for (const { tab, n } of db.prepare('SELECT tab,count(*) AS n FROM writes GROUP BY tab').all())
      counts[tab] = n
    db.exec('DELETE FROM writes')
    return counts
  }
}

async function scoped(store, db) {
  const measure = counters(db)
  const session = store.state.sessions[0]
  const task = store.state.tasks[0]
  const row = (table, id) => JSON.parse(db.prepare('SELECT body FROM ' + table + ' WHERE id=?').get(id).body)
  const methods = [
    [
      'commitSession',
      () => store.commitSession(session, () => session.unread++),
      () => assert.equal(row('sessions', session.id).unread, session.unread),
    ],
    [
      'saveReply',
      () => {
        session.unread++
        store.saveReply(session, 'turn', () => assert.fail())
      },
      () => assert.equal(row('sessions', session.id).unread, session.unread),
    ],
    [
      'commitTask',
      () => store.commitTask(task, undefined, () => task.updatedAt++),
      () => assert.equal(row('jobs', task.id).updatedAt, task.updatedAt),
    ],
    [
      'commitConfig',
      () =>
        store.commitConfig(() => {
          store.state.settings = { ...store.state.settings, budget: store.state.settings.budget + 1 }
        }),
      () => assert.equal(row('workspace', 1).settings.budget, store.state.settings.budget),
    ],
    ['explicitSave', () => store.save(), () => {}],
  ]
  const samples = []
  for (const [method, commit, check] of methods) {
    const rounds = []
    for (let i = 0; i < repetitions; i++) {
      const batch = await nextBatch(store, commit)
      const writes = measure()
      check()
      assert.equal(batch.events.length, 0)
      rounds.push({
        writes,
        total: Object.values(writes).reduce((sum, n) => sum + n, 0),
        reset: batch.reset,
        batchSessions: batch.sessions.length,
        batchTasks: batch.tasks.length,
        config: batch.config,
      })
    }
    samples.push({ method, rounds })
  }
  return samples
}

async function run(ref, name) {
  const { dir, revision } = source(ref, name)
  const blobs = Object.fromEntries(files.map((file) => [file, git('hash-object', join(dir, file))]))
  const { createApp } = await import(pathToFileURL(join(dir, 'server/app.ts')).href)
  const dataDir = join(root, name + '-data')
  const service = await createApp({ dataDir, demos: false, detect: false })
  const server = createServer(service.app)
  const { store } = service,
    { state } = store
  const db = new DatabaseSync(join(dataDir, 'studio.sqlite'))
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const host = 'http://127.0.0.1:' + server.address().port + '/api'
    const login = await fetch(host + '/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'admin', password: process.env.SERVICECAT_ADMIN_PASSWORD }),
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    await login.json()
    assert.equal(state.sessions.length, 0)
    assert.equal(state.tasks.length, 0)
    const at = Date.now()
    for (let i = 0; i < size; i++) {
      const id = 's-' + i
      state.sessions.push({
        id,
        name: id,
        agentId: 'mia',
        channel: 'chat',
        status: 'active',
        intents: [],
        messages: [{ id: 'm-' + i, text: '', streaming: true, role: 'assistant', createdAt: at }],
        createdAt: at,
        updatedAt: at,
        unread: 0,
      })
      state.tasks.push({
        id: 't-' + i,
        sessionId: id,
        agentId: 'mia',
        capabilityId: 'order.query',
        intentId: 'i-' + i,
        status: 'completed',
        attempts: 1,
        input: {},
        createdAt: at,
        updatedAt: at,
      })
    }
    await nextBatch(store, () => store.save(true))
    const fanout = []
    for (const n of streams) fanout.push(await sse(service, host, cookie, n))
    const saves = await scoped(store, db)
    assert.deepEqual(
      Object.fromEntries(files.map((file) => [file, git('hash-object', join(dir, file))])),
      blobs,
    )
    return { revision, blobs, fanout, saves }
  } finally {
    db.close()
    server.closeAllConnections()
    server.close()
    service.close()
  }
}
try {
  const before = await run(base, 'before')
  const after = await run(candidate, 'after')
  const report = {
    node: process.version,
    description:
      'Per tick counts from real local HTTP SSE connections and SQLite AFTER INSERT/UPDATE triggers. Both versions use the installed dependencies, one fresh workspace and admin login per revision. Timing and database file sizes are not measured.',
    fixture: { sessions: size, tasks: size, repetitions, streams },
    before,
    after,
  }
  for (const revision of [before, after]) {
    for (const row of revision.fanout)
      for (const trial of row.rounds) {
        assert.equal(trial.deliveredFrames, row.connections * 2)
        assert.equal(trial.patchEncodes, revision === before ? row.connections : 1)
        assert.equal(trial.tokenEncodes, revision === before ? row.connections : 1)
      }
    for (const row of revision.saves)
      for (const trial of row.rounds) {
        const full = revision === before || row.method === 'explicitSave'
        assert.equal(trial.reset, full)
        assert.equal(trial.total, full ? 2 * size + 1 : row.method === 'commitTask' ? 2 : 1)
      }
  }
  console.log(JSON.stringify(report, null, 2))
} finally {
  rmSync(root, { recursive: true, force: true })
}
