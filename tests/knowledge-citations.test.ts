import assert from 'node:assert/strict'
import { countCitations, scanDifferences } from '../knowledgeDifferences.ts'
import { test } from 'node:test'
import { indexCases, citedTurns, liveCitation, citationVersion, type CaseScope } from '../ruleCases.ts'
import type { Ontology, OntologyNode } from '../ontology.ts'
import type { Turn } from '../turns.ts'
import type { Task } from '../shared.ts'

const id = '1'.repeat(32),
  live = '2'.repeat(32),
  old = '3'.repeat(32)
const doc: OntologyNode = {
  id,
  name: '租户文档',
  ref: 'faq',
  type: 'document',
  source: 'tenant',
  status: 'published',
  liveRevision: live,
}
const citation = liveCitation(doc)!
const scope: CaseScope = { kind: 'ontology', key: id, citation }
function graph(node = doc): Ontology {
  return {
    truncated: false,
    nodes: [node, { id: 'category', type: 'category', name: '改版分类', source: 'tenant' }],
    edges: [{ id: 'edge', from: id, type: 'belongsTo', to: 'category', source: 'tenant' }],
    tags: [{ id: 'tag', sessionId: 'manual', messageId: 'q', nodeId: id, by: 'operator', at: 1 }],
  }
}
function turn(sid: string, ...versions: (string | undefined)[]): Turn {
  const input = { id: 'q', role: 'user' as const, text: '咨询', createdAt: 1 }
  const jobs: Task[] = versions.map((documentRevision, i) => ({
    id: 'j' + i,
    intentId: 'i' + i,
    sessionId: sid,
    capabilityId: 'knowledge.query',
    status: 'completed',
    createdAt: 1,
    updatedAt: 2,
    attempts: 1,
    input: {},
    result: {
      documentRevision,
      documentEntityId: id,
      documentId: 'faq',
      source: { scope: 'tenant' },
      message: '片段' + i,
    },
  }))
  return {
    session: {
      id: sid,
      agentId: 'mia',
      name: '顾客',
      channel: 'chat',
      status: 'active',
      createdAt: 1,
      updatedAt: 2,
      messages: [input],
      intents: [],
    },
    input,
    ordinal: 1,
    responses: [],
    intents: [],
    jobs,
    events: [],
  }
}

test('多任务同轮按版本归组，区分旧记录和人工标签，不将旧版及未发布草稿分类倒推给历史轮次', () => {
  const recent = turn('current', live, live, old)
  const past = turn('past', old),
    legacy = turn('legacy', undefined),
    manual = turn('manual')
  const turns = [recent, past, legacy, manual]
  const index = indexCases(turns, graph())
  const actual = citedTurns(index, scope)!
  assert.deepEqual([...actual.keys()], [recent, past, legacy])
  assert.deepEqual([...actual.get(recent)!.get(live)!], ['片段0', '片段1'])
  assert.deepEqual(
    [...actual.get(recent)!.keys()].map((r) => citationVersion(r, live)),
    ['current', 'historical'],
  )
  assert.deepEqual(
    [...actual.get(legacy)!.keys()].map((r) => citationVersion(r, live)),
    ['unknown'],
  )
  assert.deepEqual(index.buckets.ontology.get(id), turns)
  assert.deepEqual(index.buckets.ontology.get('category'), [recent, manual])
  const tagged = graph()
  tagged.tags!.push({ id: 'second', sessionId: 'past', messageId: 'q', nodeId: id, by: 'operator', at: 1 })
  const marked = indexCases(turns, tagged)
  assert.deepEqual(marked.buckets.ontology.get('category'), [recent, manual])
  assert.deepEqual([...citedTurns(marked, scope)!.get(past)!.keys()], [old])
  const draft = indexCases(turns, graph({ ...doc, status: 'modified' }))
  assert.equal(draft.buckets.ontology.has('category'), false)
  assert.equal(citedTurns(draft, scope)!.size, 3)
})

test('图谱换版、同名文档重建、来源及公开 ID 错配均使旧引用入口失效', () => {
  const index = indexCases([turn('real', live)], graph())
  for (const patch of [
    { source: 'platform' as const },
    { ref: 'other' },
    { liveRevision: old },
    { liveRevision: live.slice(1) },
  ]) {
    assert.equal(citedTurns(index, { ...scope, citation: { ...citation, ...patch } }), undefined)
  }
  for (const patch of [
    { id: old },
    { status: 'draft' as const },
    { type: 'category' as const },
    { liveRevision: undefined },
    { liveRevision: old },
  ]) {
    assert.equal(citedTurns(indexCases([], graph({ ...doc, ...patch })), scope), undefined)
  }
  assert.equal(citedTurns(index, { ...scope, kind: 'prompt' }), undefined)
  assert.equal(citedTurns(indexCases([], graph()), scope)?.size, 0)
})

test('任务必须实际成功、同一会话、版本格式正确，排除伪造来源和沙盒', () => {
  const attempts = [
    { status: 'failed' },
    { sessionId: 'other' },
    { capabilityId: 'fake' },
    { sandbox: true },
  ].map((patch, i) => {
    const t = turn('bad' + i, live)
    Object.assign(t.jobs[0], patch)
    return t
  })
  for (const patch of [
    { documentEntityId: old },
    { documentId: 'different' },
    { documentRevision: false },
    { source: { scope: 'platform' } },
    { source: null },
  ]) {
    const t = turn('patch' + attempts.length, live)
    Object.assign(t.jobs[0].result as object, patch)
    attempts.push(t)
  }
  const demo = turn('demo', live)
  demo.session.demo = true
  assert.equal(
    citedTurns(indexCases([...attempts, demo, turn('badVersion', 'malformed')], graph()), scope)!.size,
    0,
  )
})

test('数值核查按真实引用轮次统计，保留同轮新旧两次命中，排除演练、跨源和无关消息的 Badcase', () => {
  const tenant = [
    {
      id: 'faq',
      title: '耳机保修',
      keywords: [],
      content: '保修一年。',
      modified: false,
      updatedAt: 5,
      publishedAt: 5,
      entityId: id,
      liveRevision: live,
    },
  ]
  const gen = scanDifferences(
    {
      tenant,
      platform: [{ ...tenant[0], entityId: '7'.repeat(32), content: '保修三年。' }],
      canManagePlatform: false,
      tokenActive: false,
    },
    'tenant',
  )
  let result = gen.next()
  while (!result.done) result = gen.next()
  const one = turn('s', live, live, old)
  const two = turn('b', old)
  const dry = turn('dry', live)
  dry.session.demo = true
  const other = turn('other', live)
  other.jobs[0].result = { ...(other.jobs[0].result as object), source: { scope: 'platform' } }
  const list = [one, two, dry, other]
  for (const t of list) {
    t.session.messages.push(t.input)
    for (const task of t.jobs) {
      task.intentId = t.session.id + task.intentId
      t.session.intents.push({
        id: task.intentId,
        messageId: 'q',
        type: 'knowledge.query',
        confidence: 1,
        revision: 1,
        status: 'matched',
        risk: 'low',
        entities: {},
        createdAt: 1,
        capabilityId: task.capabilityId,
      })
    }
  }
  const counts = countCitations(result.value, {
    sessions: list.map((t) => t.session),
    tasks: list.flatMap((t) => t.jobs),
    badCases: ['b', 'dry', 'other'].map((sessionId) => ({
      sessionId,
      messageId: 'q',
      id: 'case-' + sessionId,
      agentId: 'mia',
      text: '咨询',
      expected: 'knowledge.query',
      observed: 'knowledge.query',
      cause: 'knowledge',
      owner: '',
      outcome: '',
      notes: '',
      status: 'open',
      createdAt: 4,
      updatedAt: 4,
      createdBy: 'admin',
      updatedBy: 'admin',
    })),
  })
  assert.deepEqual([...counts], [[id, { total: 2, current: 1, issues: 1 }]])
})
