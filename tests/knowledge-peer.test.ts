import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatementSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Article, KnowledgeScope, Match, PausedMatch } from '../knowledge.ts'
import { knowledgeService, library } from '../server/knowledge.ts'
import { resolveAnswer } from '../server/knowledgeQuery.ts'
import { openStore } from '../server/store.ts'

type Library = ReturnType<typeof library>
const day = 86400000

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-knowledge-peer-'))
  const resources: { close(): void }[] = []
  const track = <T extends { close(): void }>(resource: T) => {
    resources.push(resource)
    return resource
  }
  t.after(() => {
    try {
      for (const resource of resources.reverse()) resource.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  // Distinct commits need not be distinguishable by timestamps.
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const open = (scope: KnowledgeScope) => track(library(dir, scope))
  return { dir, open, track, now }
}
const article = (id: string, title: string, content = title + '说明。'): Article => ({
  id,
  title,
  keywords: [title],
  content,
})
function ticket(lib: Library, id: string) {
  const revision = lib.list(true).find((row) => row.id === id)?.revision
  assert.ok(revision)
  return { id, revision }
}
function one(lib: Library, doc: Article) {
  const hits = lib.search(doc.title)
  assert.equal(hits.length, 1, doc.title)
  const [hit] = hits
  assert.equal(hit.id, doc.id)
  assert.equal(hit.title, doc.title)
  assert.equal(hit.passage, doc.content)
  assert.ok(hit.entityId && hit.liveRevision)
  return hit
}

for (const scope of ['tenant', 'platform'] as const) {
  test(scope + ' 两个写连接本地提交不应覆盖尚未同步的对方修改，旧读连接也只见最新实体', (t) => {
    const { open } = workspace(t)
    const a = open(scope),
      b = open(scope),
      reader = open(scope)
    const x = article('x', '星光积分'),
      y = article('y', '雪松售后')
    const gone = article('gone', '梨花预约'),
      same = article('same', '金桂取票')
    a.save([x, y, gone, same], true)
    const peers = [a, b, reader]
    for (const peer of peers) for (const doc of [x, y, gone, same]) one(peer, doc)
    const original = one(reader, same)
    const stale = ticket(a, same.id)
    const nextX = article(x.id, '海岛接送')
    const nextY = article(y.id, '云杉换货')
    // Neither writer searches between commits. A local index update cannot
    // acknowledge earlier commits from the other connection.
    a.save([nextX], true)
    b.save([nextY], true)
    a.remove(gone.id, true)
    b.remove(same.id, false)
    b.save([same], true)
    const local = article('local', '紫竹会员')
    a.save([local], true)
    assert.equal(a.remove(same.id, false, stale.revision), false)
    for (const peer of peers) {
      for (const old of [x, y, gone]) assert.deepEqual(peer.search(old.title), [])
      for (const doc of [nextX, nextY, local]) one(peer, doc)
      const current = one(peer, same)
      assert.equal(current.publishedAt, original.publishedAt)
      assert.notEqual(current.entityId, original.entityId)
      assert.notEqual(current.liveRevision, original.liveRevision)
      assert.deepEqual(current, one(reader, same))
    }
  })
}

test('本地发布刚提交即被另一连接删除，同一间隙发布的其他文章也必须可检索', (t) => {
  const { open } = workspace(t)
  const a = open('tenant'),
    b = open('tenant'),
    reader = open('tenant')
  const initial = article('same', '月亮保修'),
    intermediate = article('same', '临时折扣'),
    extra = article('new', '珊瑚配送')
  a.save([initial], true)
  one(reader, initial)
  // Interleave after the writer lock has been released, before the caller
  // can update its search index. No sleeps or assumptions about DB tables.
  const exec = a.db.exec.bind(a.db)
  let intervened = false
  const hook = t.mock.method(a.db, 'exec', (sql: string) => {
    exec(sql)
    if (!intervened && /^COMMIT\b/i.test(sql.trim())) {
      intervened = true
      one(b, intermediate)
      b.remove(intermediate.id, false)
      b.save([extra], true)
    }
  })
  assert.ok(a.save([intermediate], true))
  hook.mock.restore()
  assert.ok(intervened)
  for (const lib of [a, b, reader]) {
    assert.deepEqual(lib.search(initial.title), [])
    assert.deepEqual(lib.search(intermediate.title), [])
    one(lib, extra)
  }
})

test('批次中间版本冲突回滚，不能让已暂存的前半批进入本地或其他连接的检索', (t) => {
  const { open } = workspace(t)
  const a = open('tenant'),
    b = open('tenant'),
    reader = open('tenant')
  const left = article('a', '桂花门票'),
    right = article('b', '沙滩租赁')
  const next = article('a', '翠鸟登记'),
    rejected = article('b', '错误草稿'),
    correct = article('b', '蓝鲸退费')
  a.save([left, right], true)
  const peers = [a, b, reader]
  for (const peer of peers) one(peer, left)
  const prior = reader.list(false)
  b.save([next, rejected], false)
  const batch = [ticket(b, left.id), ticket(b, right.id)]
  a.save([correct], false)
  assert.equal(b.release(batch), false)
  const inserted = article('c', '未提交条目')
  assert.equal(b.save([inserted, next], true, null), false)
  for (const peer of peers) {
    assert.deepEqual(peer.list(false), prior)
    for (const doc of [left, right]) one(peer, doc)
    for (const doc of [next, rejected, correct, inserted]) assert.deepEqual(peer.search(doc.title), [])
  }
  assert.ok(a.release([batch[0], ticket(a, right.id)]))
  for (const peer of peers) {
    for (const doc of [left, right, rejected, inserted]) assert.deepEqual(peer.search(doc.title), [])
    for (const doc of [next, correct]) one(peer, doc)
  }
})

test('单次跨连接发布超过 512 个变更后旧索引能补齐首尾、清理缺失项，并继续接收小批更新', (t) => {
  const { open } = workspace(t)
  const a = open('platform'),
    b = open('platform'),
    reader = open('platform')
  // Each two-character title carries a distinct posting. Query every one,
  // including a replacement of a previously indexed document at the head.
  const docs = Array.from({ length: 513 }, (_, i) =>
    article('entry-' + i, '档' + String.fromCodePoint(0x4e00 + i)),
  )
  const head = article(docs[0].id, '旧版凭证'),
    withdrawn = article('gone', '风车租借')
  a.save([head, withdrawn], true)
  one(reader, head)
  one(reader, withdrawn)
  function verifyBatch(expected: Article[]) {
    const live = new Map(reader.list(false).map((row) => [row.id, row]))
    for (const doc of expected) {
      const hit = one(reader, doc)
      assert.equal(hit.entityId, live.get(doc.id)?.entityId)
      assert.equal(hit.liveRevision, live.get(doc.id)?.liveRevision)
    }
  }
  // One storage transaction, not 513 synchronizations.
  b.save(docs, true)
  verifyBatch(docs)
  assert.deepEqual(reader.search(head.title), [])
  one(reader, withdrawn)
  a.remove(withdrawn.id, true)
  const revised = docs.map((doc) => ({ ...doc, content: doc.title + '新内容。' }))
  b.save(revised, true)
  verifyBatch(revised)
  assert.deepEqual(reader.search(withdrawn.title), [])
  const replacement = article(docs[0].id, '海盐礼品')
  a.save([replacement], true)
  for (const peer of [a, b, reader]) {
    one(peer, replacement)
    assert.deepEqual(peer.search(docs[0].title), [])
    one(peer, revised.at(-1)!)
  }
})

test('跨连接只修改到期策略也会刷新分库候选，复核、撤回和重发按来源与原编号独立生效', (t) => {
  const { dir, now, open, track } = workspace(t)
  const tenant = open('tenant'),
    otherTenant = open('tenant')
  const platform = open('platform'),
    otherPlatform = open('platform')
  const store = track(openStore(dir, false))
  const service = track(knowledgeService(dir, open('platform'), false, store))
  const query = '枫叶手环保修'
  const series = (source: string) =>
    Array.from({ length: 6 }, (_, i) => ({
      ...article(String(i), query, query + source + i),
      sourceUpdatedAt: now - 8 * day,
      reviewAfterDays: 7,
    }))
  const local = series('租户'),
    shared = series('平台')
  const key = ({ scope, id }: Pick<Match, 'scope' | 'id'>) => scope[0] + id
  function check(eligible: string, excluded: string[], at = now) {
    const paused = new Map<string, PausedMatch>()
    const hits = service.search(query, at, paused)
    assert.deepEqual(hits, service.search(query, at))
    assert.equal(hits.map(key).join(' '), eligible)
    const hidden = [...paused.values()]
    assert.deepEqual(hidden.map(key).sort(), excluded)
    assert.ok(hidden.every((m) => !('passage' in m)))
    return { hits, hidden }
  }
  tenant.save(local, true)
  platform.save(shared, true)
  const baseline = check('t0 t1 t2 t3 t4 p0 p1 p2', []).hits
  const stop = (doc: Article) => ({ ...doc, pauseWhenDue: true })
  const draft = local.slice(0, 3).map(stop)
  tenant.save(draft, false)
  assert.deepEqual(check('t0 t1 t2 t3 t4 p0 p1 p2', []).hits, baseline)
  assert.ok(otherTenant.release(draft.map((doc) => ticket(otherTenant, doc.id))))
  platform.save([stop(shared[0])], true)
  const { hidden } = check('t3 t4 t5 p1 p2 p3 p4 p5', ['p0', 't0', 't1', 't2'])
  for (const entry of hidden) {
    const prior = baseline.find((hit) => key(hit) === key(entry))!
    assert.equal(entry.liveRevision, prior.liveRevision)
    assert.equal(entry.entityId, prior.entityId)
  }
  assert.equal(tenant.verify('0', ticket(tenant, '0').revision), now)
  otherPlatform.remove('0', true)
  const { hits } = check('t0 t3 t4 t5 p1 p2 p3 p4', ['t1', 't2'])
  assert.equal(hits[0].verifiedAt, now)
  assert.equal(hits[0].liveRevision, baseline[0].liveRevision)
  otherTenant.save([{ ...local[1], pauseWhenDue: false }], true)
  platform.save([{ ...shared[0], pauseWhenDue: false }], true)
  const resumed = check('t0 t1 t3 t4 t5 p0 p1 p2', ['t2']).hits
  assert.notEqual(resumed[5].entityId, baseline[5].entityId)
  assert.equal(resumed[1].liveRevision, baseline[1].liveRevision)
  check('t1 t3 t4 t5 p0 p1 p2 p3', ['t0', 't2'], now + 7 * day)
})

// Interleave once after the reader observes its version, before it fetches
// changed rows. Disarm before writing so the writer's own reads cannot fire it.
function duringRefresh(t: TestContext, reader: Library, query: string, commit: () => void) {
  let armed = true
  const get = StatementSync.prototype.get
  const hook = t.mock.method(
    StatementSync.prototype,
    'get',
    function (this: StatementSync, ...args: unknown[]) {
      const row = Reflect.apply(get, this, args)
      if (armed) {
        armed = false
        commit()
      }
      return row
    },
  )
  try {
    const result = reader.search(query)
    assert.equal(armed, false)
    return result
  } finally {
    hook.mock.restore()
  }
}

test('读取版本后发生批次更新，同次检索只能看到提交前或提交后的完整组合', (t) => {
  const { open } = workspace(t)
  const a = open('tenant'),
    b = open('tenant'),
    reader = open('tenant')
  const title = '青梅续费'
  const left = article('a', title, '旧甲'),
    right = article('b', title, '旧乙')
  a.save([left, right], true)
  assert.deepEqual(
    reader.search(title).map((m) => m.passage),
    ['旧甲', '旧乙'],
  )
  a.save([{ ...left, content: '中间甲' }], true)
  const seen = duringRefresh(t, reader, title, () => {
    b.save(
      [
        { ...left, content: '新甲' },
        { ...right, content: '新乙' },
      ],
      true,
    )
  }).map((m) => m.passage)
  assert.deepEqual(seen, seen[0] === '中间甲' ? ['中间甲', '旧乙'] : ['新甲', '新乙'])
  assert.deepEqual(
    reader.search(title).map((m) => m.passage),
    ['新甲', '新乙'],
  )
})

test('版本读取后连续变更挤掉整个窗口，不能漏掉读取前已提交的撤销', (t) => {
  const { open } = workspace(t)
  const a = open('platform'),
    b = open('platform'),
    reader = open('platform')
  const old = article('old', '牡丹服务')
  a.save([old], true)
  one(reader, old)
  a.remove(old.id, true)
  const first = article('head', '秋月说明'),
    last = article('tail', '青山登记')
  const middle = Array.from({ length: 511 }, (_, i) => article(String(i), '普通资料'))
  const result = duringRefresh(t, reader, old.title, () => {
    b.save([first, ...middle, last], true)
  })
  assert.deepEqual(result, [])
  assert.deepEqual(reader.search(old.title), [])
  one(reader, first)
  one(reader, last)
})

test('回放缓存保持知识命中、暂停标记和解释一致，调用方修改不污染重用结果', (t) => {
  const { dir, open, track, now } = workspace(t)
  const peer = open('platform')
  const store = track(openStore(dir, false))
  const service = track(knowledgeService(dir, open('platform'), false, store))
  peer.save(
    [
      article('active', '星光积分'),
      {
        ...article('due', '星光积分'),
        pauseWhenDue: true,
        reviewAfterDays: 1,
        sourceUpdatedAt: now - 2 * day,
      },
      article('alias', '工作时间'),
    ],
    true,
  )
  const read = service.replayRead()
  for (const text of ['星光积分', '营业时间', '未命中', '很长'.repeat(300)]) {
    for (const initial of [false, false, true]) {
      const expected = { found: initial }
      const actual = { found: initial }
      const hits = read.search(text, now, actual)
      assert.deepEqual(hits, service.search(text, now, expected))
      assert.deepEqual(actual, expected)
      if (hits.length) {
        hits[0].passage = '篡改结果'
        hits[0].location?.headings.push('篡改标题')
        if (hits[0].retrieval) hits[0].retrieval.final = -1
      }
      hits.length = 0
    }
    const expected = new Map<string, PausedMatch>()
    const actual = new Map<string, PausedMatch>()
    assert.deepEqual(read.search(text, now, actual), service.search(text, now, expected))
    assert.deepEqual(actual, expected)
    if (text === '星光积分') assert.equal(actual.size, 1)
  }
  assert.ok(read.current())
  peer.remove('active', true)
  assert.equal(read.current(), false)
  assert.deepEqual(service.replayRead().search('星光积分'), [])
})

test('回放和线上答复都不能把检索首条当作冲突条款的答案', (t) => {
  const { dir, open, track } = workspace(t)
  const store = track(openStore(dir, false))
  const peer = open('tenant')
  const service = track(knowledgeService(dir, open('platform'), false, store))
  const query = '耳机保修'
  peer.save([article('a', query, '耳机保修期一年。'), article('b', query, '耳机保修期两年。')], true)
  const live = resolveAnswer(service.search, query)
  assert.equal(live.needsReview, true)
  const read = service.replayRead()
  assert.equal(read.search(query).length, 2)
  for (let i = 0; i < 2; i++) assert.deepEqual(resolveAnswer(read.search, query), live)
  peer.remove('b', true)
  assert.equal(read.current(), false)
  const current = service.replayRead()
  assert.equal(resolveAnswer(current.search, query).hit?.id, 'a')
  resolveAnswer(current.search, query).hit?.location?.headings.push('篡改标题')
  assert.deepEqual(resolveAnswer(current.search, query), resolveAnswer(service.search, query))
})
