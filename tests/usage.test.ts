import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { openUsage, readTokenReport } from '../server/usage.ts'
import { openStore } from '../server/store.ts'
import { usage } from '../server/app.ts'
import { tokenCounts, tokenScene, type TokensReport } from '../usage.ts'
import { environment, credential } from './httpFixture.ts'

const noEstimates = {
  local: 0,
  mixed: 0,
  inputEstimated: 0,
  outputEstimated: 0,
  totalEstimated: 0,
}

test('用量从旧库所有留存记录一次性补计，事件滚动、清理与重启不会重置预算', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-usage-'))
  let store = openStore(dir, false)
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  Object.assign(store.state.settings, { inputPrice: 1, outputPrice: 3 })
  store.emit('model.completed', 's', {
    modelId: 'a',
    model: 'fixture',
    inputTokens: 1000000,
    outputTokens: 1000000,
  })
  store.emit('model.failed', 's', { modelId: 'a', inputTokens: 2000000 })
  store.save(true)
  for (let i = 0; i < 3001; i++) store.emit('asr.partial.received', 's')
  store.save()
  assert.equal(store.state.events.length, 3000)
  assert.equal(usage(store.state), 4)
  store.close()
  // Reconstruct a pre-meter database with one call outside the in-memory window.
  const legacy = new DatabaseSync(join(dir, 'studio.sqlite'))
  legacy.exec('DROP TABLE model_usage')
  legacy.close()
  store = openStore(dir, false)
  assert.equal(usage(store.state), 4)
  assert.equal(store.tokenUsage().rows[0].count, 1)
  store.emit('model.completed', 's', {
    modelId: 'a',
    model: 'fixture',
    inputTokens: 1000000,
    outputTokens: -3,
  })
  store.emit('model.completed', 's', { modelId: 'b', model: 'other', outputTokens: 1000000 })
  store.save()
  assert.equal(usage(store.state), 8)
  store.state.settings.retentionDays = 0
  store.state.events.forEach((e) => (e.time = 0))
  store.trim()
  assert.equal(store.state.events.length, 0)
  assert.equal(usage(store.state), 8)
  store.close()
  store = openStore(dir, false)
  assert.equal(usage(store.state), 8)
  assert.deepEqual(
    store.state.modelUsage?.map(({ id, count }) => [id, count]),
    [
      ['a', 2],
      ['b', 1],
    ],
  )
})

test('模型用量按租户隔离，管理员收到实时累计，超预算后阻止后续调用', async (t) => {
  const { admin, account, guest, browser, store } = await environment(t)
  const operator = await account('operator')
  let calls = 0
  const upstream = createServer((req, res) => {
    calls++
    req.resume()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [{ message: { content: '收到。' } }],
        usage: { prompt_tokens: 100, completion_tokens: 5 },
      }),
    )
  }).listen(0, '127.0.0.1')
  t.after(() => {
    upstream.closeAllConnections()
    upstream.close()
  })
  await once(upstream, 'listening')
  const addr = upstream.address()
  assert.ok(addr && typeof addr === 'object')
  const { id: modelId } = await admin.call(
    '/models',
    {
      name: '本机示例',
      baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
      model: 'fixture',
      provider: 'openai',
      active: true,
      stream: false,
    },
    201,
  )
  await admin.call('/settings', { inputPrice: 10000, outputPrice: 0, budget: 1 })
  const { id } = await guest.call('/sessions', {}, 201)
  const updates = await admin.events()
  await updates.read()
  try {
    await guest.call('/sessions/' + id + '/messages', { text: '你好呀' })
    let data = (await updates.read()).data
    while (!data.modelUsage) data = (await updates.read()).data
    assert.deepEqual(data.modelUsage, [{ id: modelId, model: 'fixture', count: 1, input: 100, output: 5 }])
  } finally {
    await updates.cancel()
  }
  assert.equal(usage(store.state), 1)
  const tokenReport: TokensReport = await admin.call('/usage/tokens')
  assert.deepEqual(tokenReport.rows, [
    {
      id: modelId,
      model: 'fixture',
      day: tokenReport.today,
      scene: 'chat',
      count: 1,
      input: 100,
      output: 5,
      total: 105,
      reported: 1,
      partial: 0,
      missing: 0,
      inputReported: 1,
      outputReported: 1,
      totalReported: 1,
      ...noEstimates,
    },
  ])
  for (let i = 0; i < 3001; i++) store.emit('asr.partial.received', id)
  store.save()
  await guest.call('/sessions/' + id + '/messages', { text: '今天心情怎么样' })
  assert.equal(calls, 1)
  assert.ok(
    store.state.events.some((e) => e.type === 'model.failed' && String(e.data.error).includes('预算')),
  )
  assert.equal((await operator.call('/state')).modelUsage, undefined)
  assert.equal((await guest.call('/state')).modelUsage, undefined)
  const password = credential()
  await admin.call('/tenants', { slug: 'lamp', name: '台灯', password }, 201)
  const other = browser(false, 'lamp')
  await other.call('/auth/login', { name: 'admin', password })
  assert.equal((await other.call('/state')).modelUsage, undefined)
  assert.deepEqual((await other.call('/usage/tokens')).rows, [])
  assert.deepEqual(await admin.call('/usage/tokens'), tokenReport)
  await operator.call('/usage/tokens', undefined, 403)
  await (await account('agent')).call('/usage/tokens', undefined, 403)
  await guest.call('/usage/tokens', undefined, 403)
  await browser().call('/usage/tokens', undefined, 401)
  await admin.call('/settings', { budget: 2 })
  await guest.call('/sessions/' + id + '/messages', { text: '今天心情怎么样' })
  assert.equal(calls, 2)
  assert.equal(usage(store.state), 2)
  assert.equal((await admin.call('/usage/tokens')).rows[0].total, 210)
})

test('按模型和场景区分完整、部分、未上报，单侧下限不冒充总量，明确零值可计数', async (t) => {
  const env = await environment(t)
  const { admin, store } = env
  const log = (data: Record<string, unknown>, session = 's', id = 'a') => {
    store.emit('model.completed', session, {
      modelId: id,
      model: 'fixture',
      prompt: '仅用于本地测试',
      ...data,
    })
    return store.state.events.at(-1)!
  }
  log({ inputTokens: 12, outputTokens: 4 })
  const single = log({ inputTokens: 3, outputTokens: null })
  log({ inputTokens: null, outputTokens: 5, totalTokens: 9 })
  log({ inputTokens: null, outputTokens: null, totalTokens: 10 })
  log({ inputTokens: null, outputTokens: null })
  const oldZero = log({ inputTokens: 0, outputTokens: 0 })
  const zero = log({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })
  log({ scene: 'copilot', inputTokens: null, outputTokens: 0 }, '')
  log({ scene: 'evidence', totalTokens: 0 }, '')
  const prompt = log({ source: 'prompt.preview', inputTokens: 2, outputTokens: 1 }, '')
  log({ scene: 'unknown', inputTokens: -3, outputTokens: 0.5, totalTokens: 'NaN' }, '')
  log({ inputTokens: 0, outputTokens: 0, usageReported: true }, 's', 'b')
  store.emit('model.failed', 's', { modelId: 'a', inputTokens: 999 })
  store.save()
  assert.deepEqual(tokenCounts(single), { input: 3, output: null, total: null })
  assert.deepEqual(tokenCounts(oldZero), { input: null, output: null, total: null })
  assert.deepEqual(tokenCounts(zero), { input: 0, output: 0, total: 0 })
  assert.equal(tokenScene(prompt), 'prompt')
  const report: TokensReport = await admin.call('/usage/tokens')
  assert.equal(report.days, 90)
  assert.equal(report.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone)
  assert.match(report.today, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(report.rows.length, 6)
  assert.deepEqual(report.rows[0], {
    id: 'a',
    model: 'fixture',
    day: report.today,
    scene: 'chat',
    count: 7,
    input: 15,
    output: 9,
    total: 38,
    reported: 2,
    partial: 3,
    missing: 2,
    inputReported: 3,
    outputReported: 3,
    totalReported: 4,
    ...noEstimates,
  })
  assert.deepEqual(
    report.rows
      .slice(1)
      .map((r) => [
        r.id,
        r.scene,
        r.total,
        r.reported,
        r.partial,
        r.missing,
        r.inputReported,
        r.outputReported,
        r.totalReported,
      ]),
    [
      ['a', 'copilot', 0, 0, 1, 0, 0, 1, 0],
      ['a', 'evidence', 0, 0, 1, 0, 0, 0, 1],
      ['a', 'other', 0, 0, 0, 1, 0, 0, 0],
      ['a', 'prompt', 3, 1, 0, 0, 1, 1, 1],
      ['b', 'chat', 0, 1, 0, 0, 1, 1, 1],
    ],
  )
  assert.ok(!JSON.stringify(report).includes('仅用于本地测试'))
  await env.reopenWorkspace()
  assert.deepEqual(await admin.call('/usage/tokens'), report)
})

test('按本地 90 个自然日滚动，旧库只回填仍留存的轨迹，既有预算累计保持不变', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 4, 15, 0, 5).getTime() })
  const dir = mkdtempSync(join(tmpdir(), 'sc-token-history-'))
  const file = join(dir, 'studio.sqlite')
  let store = openStore(dir, false)
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.state.settings.retentionDays = 180
  const log = (date: Date, n: number) => {
    store.emit('model.completed', 's', { modelId: 'a', model: 'fixture', inputTokens: n, outputTokens: 1 })
    store.state.events.at(-1)!.time = date.getTime()
  }
  // This call no longer has a trace at migration time, but its budget was counted.
  log(new Date(2025, 0, 1), 100)
  store.save(true)
  store.trim()
  log(new Date(2026, 1, 14, 23, 59, 59, 999), 10)
  log(new Date(2026, 1, 15, 0, 0), 20)
  log(new Date(2026, 4, 14, 23, 59, 59, 999), 30)
  log(new Date(2026, 4, 15, 0, 0), 40)
  for (let i = 0; i < 3001; i++) store.emit('asr.partial.received', 's')
  store.save()
  const oldTotals = store.state.modelUsage
  assert.equal(oldTotals?.[0].input, 200)
  assert.equal(
    store.state.events.some((e) => e.type === 'model.completed'),
    false,
  )
  store.close()
  const db = new DatabaseSync(file)
  db.exec('DROP TABLE token_usage')
  db.close()
  store = openStore(dir, false)
  assert.deepEqual(store.state.modelUsage, oldTotals)
  const history = store.tokenUsage()
  assert.equal(history.today, '2026-05-15')
  assert.deepEqual(
    history.rows.map((r) => [r.day, r.input]),
    [
      ['2026-05-15', 40],
      ['2026-05-14', 30],
      ['2026-02-15', 20],
    ],
  )
  store.close()
  store = openStore(dir, false)
  assert.deepEqual(store.tokenUsage(), history)
  store.state.settings.retentionDays = 0
  store.trim()
  t.mock.timers.tick(24 * 60 * 60 * 1000)
  assert.deepEqual(
    store.tokenUsage().rows.map((r) => r.input),
    [40, 30],
  )
  store.trim()
  store.close()
  store = openStore(dir, false)
  assert.deepEqual(store.state.modelUsage, oldTotals)
  assert.deepEqual(
    store.tokenUsage().rows.map((r) => r.input),
    [40, 30],
  )
  const check = new DatabaseSync(file)
  try {
    assert.equal(check.prepare('SELECT count(*) AS n FROM token_usage').get()?.n, 2)
    assert.equal(check.prepare('SELECT count(*) AS n FROM events').get()?.n, 0)
  } finally {
    check.close()
  }
})

test('日桶写入出错时事件、总账与日桶一起回滚，同一调用重试只计一次', async (t) => {
  const env = await environment(t)
  const { admin, store } = env
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  const commit = () =>
    store.commitConfig(() => {
      store.emit('model.completed', 's', { modelId: 'a', inputTokens: 5, outputTokens: 3 })
      store.emit('model.completed', 's', { modelId: 'b', totalTokens: 7 })
    })
  try {
    db.exec(
      "CREATE TRIGGER reject_second BEFORE INSERT ON token_usage WHEN NEW.id='b' BEGIN SELECT RAISE(ABORT,'injected failure'); END",
    )
    assert.throws(commit, /injected failure/)
    assert.deepEqual(store.state.modelUsage, [])
    assert.deepEqual((await admin.call('/usage/tokens')).rows, [])
    assert.equal(store.state.events.filter((e) => e.type === 'model.completed').length, 0)
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM events WHERE json_extract(body,'$.type')='model.completed'").get()
        ?.n,
      0,
    )
    assert.equal(db.prepare('SELECT count(*) AS n FROM model_usage').get()?.n, 0)
    db.exec('DROP TRIGGER reject_second')
    commit()
  } finally {
    db.close()
  }
  const expected: TokensReport = await admin.call('/usage/tokens')
  assert.deepEqual(
    expected.rows.map((r) => [r.id, r.count, r.total]),
    [
      ['a', 1, 8],
      ['b', 1, 7],
    ],
  )
  await env.reopenWorkspace()
  assert.deepEqual(await admin.call('/usage/tokens'), expected)
  assert.deepEqual(
    env.store.state.modelUsage?.map((r) => [r.id, r.count]),
    [
      ['a', 1],
      ['b', 1],
    ],
  )
})

test('累计数超过 JS 安全范围不阻断正常模型统计，SQLite 原始累计仍精确保存', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-token-precision-'))
  const store = openStore(dir, false)
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const max = Number.MAX_SAFE_INTEGER
  store.emit('model.completed', 's', { modelId: 'a', inputTokens: max, outputTokens: 2 })
  assert.equal(tokenCounts(store.state.events.at(-1)!).total, null)
  store.emit('model.completed', 's', { modelId: 'a', inputTokens: 1, outputTokens: 0 })
  store.emit('model.completed', 's', { modelId: 'b', inputTokens: 4, outputTokens: 2, totalTokens: 3 })
  store.save()
  const [large, regular] = store.tokenUsage().rows
  assert.equal(large.total, Number(BigInt(max) + 3n))
  assert.equal(large.totalReported, 1)
  assert.equal(regular.total, 6)
  assert.equal(store.state.modelUsage?.[0].input, Number(BigInt(max) + 1n))
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  try {
    assert.equal(
      db.prepare("SELECT CAST(total AS TEXT) AS exact FROM token_usage WHERE id='a'").get()?.exact,
      String(BigInt(max) + 3n),
    )
    assert.equal(
      db.prepare("SELECT CAST(input AS TEXT) AS exact FROM model_usage WHERE id='a'").get()?.exact,
      String(BigInt(max) + 1n),
    )
  } finally {
    db.close()
  }
})

test('用量升级遇到坏记录时整笔回滚，修复后只补计一次', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE events (time INTEGER NOT NULL, body TEXT NOT NULL)')
  const insert = db.prepare('INSERT INTO events VALUES (?,?)')
  const time = Date.now()
  insert.run(
    time,
    JSON.stringify({
      time,
      type: 'model.completed',
      sessionId: 's',
      data: { model: 'test', inputTokens: 12, outputTokens: 3 },
    }),
  )
  insert.run(time, '{')
  assert.throws(() => openUsage(db), /malformed JSON/i)
  assert.equal(
    db.prepare("SELECT name FROM sqlite_master WHERE name IN ('token_usage','model_usage')").all().length,
    0,
  )
  db.exec('DELETE FROM events WHERE NOT json_valid(body)')
  const meter = openUsage(db)
  assert.equal(meter.tokens().rows[0].total, 15)
  assert.equal(meter.read()[0].count, 1)
  assert.deepEqual(openUsage(db).tokens(), meter.tokens())
})

test('供应商上报与本地估算分开计数，保留明确零值，个人套餐进入日报但不消耗工作空间预算', async (t) => {
  const env = await environment(t)
  const { admin, store } = env
  Object.assign(store.state.settings, { inputPrice: 1_000_000, outputPrice: 2_000_000 })
  const local = ['input', 'output', 'total']
  const record = (
    inputTokens: number | null,
    outputTokens: number | null,
    totalTokens: number | null,
    estimatedTokens?: string[],
  ) => {
    store.emit('model.completed', 's', {
      modelId: 'a',
      model: 'fixture',
      inputTokens,
      outputTokens,
      totalTokens,
      estimatedTokens,
    })
  }
  const personal = { scene: 'copilot', personalPlan: true, modelId: 'personal-token-plan', model: 'personal' }
  store.emit('model.completed', '', {
    ...personal,
    inputTokens: 40,
    outputTokens: 15,
    totalTokens: 55,
    estimatedTokens: local,
  })
  // Exclude a personal subscription even if its values are upstream figures.
  store.emit('model.completed', '', { ...personal, inputTokens: 12, outputTokens: 3, totalTokens: 15 })
  store.save()
  assert.deepEqual(store.state.modelUsage, [])
  assert.equal(usage(store.state), 0)
  record(0, 0, 0)
  record(10, 2, 12, local)
  record(5, 8, 13, ['output', 'total'])
  record(7, 4, 11, ['input', 'output'])
  record(4, 0, 4, ['input'])
  record(0, 0, 0, local)
  record(null, null, null)
  store.save()
  const report: TokensReport = await admin.call('/usage/tokens')
  assert.deepEqual(report.rows, [
    {
      day: report.today,
      id: 'a',
      model: 'fixture',
      scene: 'chat',
      count: 7,
      input: 26,
      output: 14,
      total: 40,
      reported: 1,
      partial: 3,
      missing: 3,
      local: 2,
      mixed: 3,
      inputReported: 2,
      outputReported: 2,
      totalReported: 3,
      inputEstimated: 4,
      outputEstimated: 4,
      totalEstimated: 3,
    },
    {
      day: report.today,
      id: 'personal-token-plan',
      model: 'personal',
      scene: 'copilot',
      count: 2,
      input: 52,
      output: 18,
      total: 70,
      reported: 1,
      partial: 0,
      missing: 1,
      local: 1,
      mixed: 0,
      inputReported: 1,
      outputReported: 1,
      totalReported: 1,
      inputEstimated: 1,
      outputEstimated: 1,
      totalEstimated: 1,
    },
  ])
  const budget = [{ id: 'a', model: 'fixture', count: 7, input: 5, output: 0 }]
  assert.deepEqual((await admin.call('/state')).modelUsage, budget)
  assert.equal(usage(store.state), 5)
  await env.reopenWorkspace()
  assert.deepEqual(await admin.call('/usage/tokens'), report)
  assert.deepEqual((await admin.call('/state')).modelUsage, budget)
  assert.equal(usage(env.store.state), 5)
})

test('旧日表只读时缺失列返回零，升级后同一配置切换模型不会改写已清理事件的用量', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-report-columns-'))
  const file = join(dir, 'legacy.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 4, 15, 12).getTime() })
  const old = new DatabaseSync(file)
  try {
    old.exec(`CREATE TABLE events(time INTEGER, body TEXT NOT NULL);
      CREATE TABLE model_usage(id TEXT PRIMARY KEY, model TEXT NOT NULL, count INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL);
      INSERT INTO model_usage VALUES ('a','old',2,28,8);
      CREATE TABLE token_usage(
        day TEXT NOT NULL, id TEXT NOT NULL, scene TEXT NOT NULL, model TEXT NOT NULL,
        count INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, total INTEGER NOT NULL,
        reported INTEGER NOT NULL, partial INTEGER NOT NULL, missing INTEGER NOT NULL,
        inputReported INTEGER NOT NULL, outputReported INTEGER NOT NULL, totalReported INTEGER NOT NULL,
        PRIMARY KEY(day,id,scene), CHECK(count = reported + partial + missing)
      ) WITHOUT ROWID, STRICT;
      INSERT INTO token_usage VALUES('2026-05-15','a','chat','old',2,28,8,36,2,0,0,2,2,2)`)
    // Only the later call is still retained in the trace.
    old.prepare('INSERT INTO events VALUES (?,?)').run(
      Date.now(),
      JSON.stringify({
        time: Date.now(),
        sessionId: 's',
        type: 'model.completed',
        data: { modelId: 'a', model: 'old', inputTokens: 8, outputTokens: 4 },
      }),
    )
  } finally {
    old.close()
  }
  const readonly = new DatabaseSync(file, { readOnly: true })
  const expected = {
    day: '2026-05-15',
    id: 'a',
    scene: 'chat',
    model: 'old',
    count: 2,
    input: 28,
    output: 8,
    total: 36,
    reported: 2,
    partial: 0,
    missing: 0,
    inputReported: 2,
    outputReported: 2,
    totalReported: 2,
    ...noEstimates,
  }
  try {
    assert.deepEqual({ ...readTokenReport(readonly).rows[0] }, expected)
    assert.equal(readonly.prepare('PRAGMA table_info(token_usage)').all().length, 14)
  } finally {
    readonly.close()
  }
  const db = new DatabaseSync(file)
  try {
    const meter = openUsage(db)
    assert.deepEqual({ ...meter.tokens().rows[0] }, expected)
    meter.record({
      id: 'new',
      type: 'model.completed',
      tenantId: 'default',
      sessionId: 's',
      traceId: 't',
      version: 1,
      time: Date.now(),
      data: {
        modelId: 'a',
        model: 'new',
        inputTokens: 9,
        outputTokens: 3,
        totalTokens: 12,
        estimatedTokens: ['input', 'total'],
      },
    })
    const after = openUsage(db)
    assert.deepEqual(
      after.tokens().rows.map((r) => ({ ...r })),
      [
        {
          ...expected,
          model: 'new',
          count: 1,
          input: 9,
          output: 3,
          total: 12,
          reported: 0,
          partial: 1,
          mixed: 1,
          inputEstimated: 1,
          totalEstimated: 1,
          inputReported: 0,
          outputReported: 1,
          totalReported: 0,
        },
        expected,
      ],
    )
    assert.deepEqual({ ...after.read()[0] }, { id: 'a', model: 'new', count: 3, input: 28, output: 11 })
  } finally {
    db.close()
  }
})

test('扩展日表主键保留大整数与估算标记，后续总账补计失败时同时回滚迁移', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 4, 15, 12).getTime() })
  db.exec(`CREATE TABLE events(time INTEGER NOT NULL, body TEXT NOT NULL);
    INSERT INTO events VALUES (0, '{');
    CREATE TABLE token_usage(
      day TEXT NOT NULL, id TEXT NOT NULL, scene TEXT NOT NULL, model TEXT NOT NULL,
      count INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, total INTEGER NOT NULL,
      reported INTEGER NOT NULL, partial INTEGER NOT NULL, missing INTEGER NOT NULL,
      inputReported INTEGER NOT NULL, outputReported INTEGER NOT NULL, totalReported INTEGER NOT NULL,
      local INTEGER NOT NULL, mixed INTEGER NOT NULL, inputEstimated INTEGER NOT NULL, outputEstimated INTEGER NOT NULL, totalEstimated INTEGER NOT NULL,
      PRIMARY KEY(day,id,scene), CHECK(count = reported + partial + missing)
    ) WITHOUT ROWID, STRICT;
    INSERT INTO token_usage VALUES('2026-05-15','c','copilot','legacy',2,9007199254740993,8,9007199254741001,
      0,1,1,1,0,0,1,1,1,2,2)`)
  const before = readTokenReport(db)
  const modelKey = db.prepare("SELECT pk FROM pragma_table_info('token_usage') WHERE name='model'")
  assert.throws(() => openUsage(db), /malformed JSON/i)
  assert.equal(modelKey.get()?.pk, 0)
  assert.deepEqual(readTokenReport(db), before)
  db.exec('DELETE FROM events')
  assert.deepEqual(openUsage(db).tokens(), before)
  assert.equal(modelKey.get()?.pk, 4)
  assert.equal(
    db.prepare('SELECT CAST(total AS TEXT) AS total FROM token_usage').get()?.total,
    '9007199254741001',
  )
  assert.deepEqual(openUsage(db).tokens(), before)
})

test('休眠租户无日表时只读回放最近事件，与首次启动后的统计和重启一致', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-report-readonly-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'events.sqlite')
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 4, 15, 12).getTime() })
  const db = new DatabaseSync(file)
  try {
    db.exec('CREATE TABLE events(time INTEGER, body TEXT NOT NULL)')
    const insert = db.prepare('INSERT INTO events VALUES (?,?)')
    const put = (data: Record<string, unknown>, time = Date.now(), type = 'model.completed') => {
      insert.run(
        time,
        JSON.stringify({ type, time, sessionId: 's', data: { modelId: 'a', model: 'fixture', ...data } }),
      )
    }
    put({ inputTokens: 5, outputTokens: 3 })
    put({ model: 'alternate', inputTokens: 2, outputTokens: 5 })
    put({ inputTokens: 4, outputTokens: 2, totalTokens: 6, estimatedTokens: ['output', 'total'] })
    put({ inputTokens: 999 }, Date.now(), 'model.failed')
    put({ inputTokens: 8, outputTokens: 1 }, new Date(2026, 1, 14, 23, 59).getTime())
    put({
      modelId: 'personal-token-plan',
      scene: 'copilot',
      personalPlan: true,
      inputTokens: 9,
      outputTokens: 1,
      totalTokens: 10,
      estimatedTokens: ['input', 'output', 'total'],
    })
  } finally {
    db.close()
  }
  const reader = new DatabaseSync(file, { readOnly: true })
  const legacy = readTokenReport(reader)
  try {
    assert.equal(
      reader.prepare("SELECT name FROM sqlite_master WHERE name IN ('token_usage','model_usage')").all()
        .length,
      0,
    )
    assert.deepEqual(
      legacy.rows.map((r) => [r.id, r.model, r.count, r.total, r.local, r.mixed]),
      [
        ['a', 'alternate', 1, 7, 0, 0],
        ['a', 'fixture', 2, 14, 0, 1],
        ['personal-token-plan', 'fixture', 1, 10, 1, 0],
      ],
    )
  } finally {
    reader.close()
  }
  const active = new DatabaseSync(file)
  try {
    for (let i = 0; i < 2; i++) {
      const meter = openUsage(active)
      assert.deepEqual(
        meter.tokens().rows.map((r) => ({ ...r })),
        legacy.rows,
      )
      assert.deepEqual(
        meter.read().map((r) => ({ ...r })),
        [{ id: 'a', model: 'fixture', count: 4, input: 19, output: 9 }],
      )
    }
  } finally {
    active.close()
  }
})

test('旧版混合日用量仅在留存事件逐项吻合时拆分，缺失、过期、坏数据和来源不一致的记录不动', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 4, 15, 12).getTime() })
  db.exec(`CREATE TABLE events(time INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE INDEX by_time ON events(time);
    CREATE TABLE model_usage(id TEXT PRIMARY KEY, model TEXT NOT NULL, count INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL);
    INSERT INTO model_usage VALUES ('ok','B',9,444,333);
    CREATE TABLE token_usage(
      day TEXT NOT NULL, id TEXT NOT NULL, scene TEXT NOT NULL, model TEXT NOT NULL,
      count INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, total INTEGER NOT NULL,
      reported INTEGER NOT NULL, partial INTEGER NOT NULL, missing INTEGER NOT NULL,
      inputReported INTEGER NOT NULL, outputReported INTEGER NOT NULL, totalReported INTEGER NOT NULL,
      local INTEGER NOT NULL, mixed INTEGER NOT NULL, inputEstimated INTEGER NOT NULL, outputEstimated INTEGER NOT NULL, totalEstimated INTEGER NOT NULL,
      PRIMARY KEY(day,id,scene), CHECK(count = reported + partial + missing)
    ) WITHOUT ROWID, STRICT;`)
  const bucket = db.prepare("INSERT INTO token_usage VALUES(?,?,'chat','B',2,9,5,14,1,1,0,2,1,1,0,1,0,1,1)")
  const insert = db.prepare('INSERT INTO events VALUES(?,?)')
  const log = (modelId: string, model: string, time = Date.now()) => {
    const usage =
      model === 'A'
        ? { inputTokens: 5, outputTokens: 3 }
        : {
            inputTokens: 4,
            outputTokens: modelId === 'wrong-value' ? 3 : 2,
            estimatedTokens: modelId === 'wrong-source' ? [] : ['output', 'total'],
          }
    insert.run(
      time,
      JSON.stringify({ time, type: 'model.completed', sessionId: 's', data: { model, modelId, ...usage } }),
    )
  }
  for (const id of ['ok', 'expired', 'missing', 'wrong-value', 'wrong-source', 'duplicate']) {
    const expired = id === 'expired'
    const time = expired ? new Date(2025, 11, 5, 12).getTime() : Date.now()
    bucket.run(expired ? '2025-12-05' : '2026-05-15', id)
    log(id, 'A', time)
    if (id !== 'missing') log(id, 'B', time)
    if (id === 'duplicate') log(id, 'A', time)
  }
  insert.run(Date.now(), '{"type":"model.completed",')
  insert.run(Date.now(), JSON.stringify({ type: 'model.completed', time: Date.now(), data: null }))
  const before = readTokenReport(db).rows
  const meter = openUsage(db)
  const restored = meter.tokens().rows
  assert.deepEqual(
    restored.filter((r) => r.id !== 'ok'),
    before.filter((r) => r.id !== 'ok'),
  )
  assert.deepEqual(
    restored
      .filter((r) => r.id === 'ok')
      .map((r) => [r.model, r.count, r.input, r.output, r.total, r.reported, r.mixed, r.totalEstimated]),
    [
      ['A', 1, 5, 3, 8, 1, 0, 0],
      ['B', 1, 4, 2, 6, 0, 1, 1],
    ],
  )
  assert.equal(db.prepare("SELECT count FROM token_usage WHERE id='expired' AND model='B'").get()?.count, 2)
  assert.deepEqual({ ...meter.read()[0] }, { id: 'ok', model: 'B', count: 9, input: 444, output: 333 })
  log('missing', 'B')
  assert.deepEqual(openUsage(db).tokens().rows, restored)
})
