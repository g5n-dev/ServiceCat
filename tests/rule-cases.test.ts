import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CaseTag, Ontology } from '../ontology.ts'
import { caseKey, indexCases, turnKey } from '../ruleCases.ts'
import type { EventRecord, Intent, Session, Task } from '../shared.ts'
import { buildTurns, type Turn } from '../turns.ts'

function turn(sessionId: string, text: string, id = 'ask'): Turn {
  const input = { id, role: 'user' as const, createdAt: 1, text }
  const session: Session = {
    id: sessionId,
    name: '同名用户',
    channel: 'chat',
    agentId: 'mia',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    intents: [],
    messages: [input],
  }
  return { session, input, ordinal: 1, responses: [], intents: [], jobs: [], events: [] }
}

function intent(id: string, ruleId?: string): Intent {
  return {
    id,
    ruleId,
    messageId: 'ask',
    type: 'invoice.get',
    confidence: 1,
    revision: 1,
    status: 'matched',
    risk: 'low',
    entities: {},
    createdAt: 1,
    capabilityId: 'unused',
  }
}

function job(id: string, intentId: string, capabilityId: string): Task {
  return {
    id,
    intentId,
    capabilityId,
    sessionId: 's',
    status: 'completed',
    attempts: 1,
    input: {},
    createdAt: 1,
    updatedAt: 1,
  }
}

function tag(t: Turn, nodeId: string): CaseTag {
  return {
    id: 'tag-' + nodeId,
    sessionId: t.session.id,
    messageId: t.input.id,
    nodeId,
    by: 'reviewer',
    at: 2,
  }
}

test('多意图、重复调用按轮计数，规则与能力分开按稳定 ID 反查，同名和配置中的未执行能力不串入', () => {
  const { session } = turn('s', '下载发票')
  session.intents = [intent('i1', 'a'), intent('i2', 'b'), intent('i3', 'a')]
  const tasks = [job('t1', 'i1', 'a'), job('t2', 'i1', 'a'), job('t3', 'i2', 'a'), job('t4', 'i3', 'another')]
  const [first] = buildTurns({ sessions: [session], tasks, events: [] })
  const second = turn('other', '下载发票')
  second.intents = [intent('i4', 'b')]
  const graph: Ontology = {
    truncated: false,
    nodes: [
      { id: 'rule-a', type: 'intent', source: 'rule', ref: 'a', name: '下载发票' },
      { id: 'rule-b', type: 'intent', source: 'rule', ref: 'b', name: '下载发票' },
      { id: 'tool-a', type: 'capability', source: 'rule', ref: 'a', name: '下载发票' },
      { id: 'unused', type: 'capability', source: 'rule', ref: 'unused', name: '下载发票' },
    ],
    edges: [
      { id: 'e1', from: 'rule-b', to: 'unused', type: 'invokes', source: 'rule' },
      { id: 'e2', from: 'rule-b', to: 'rule-a', type: 'hasChild', source: 'rule' },
    ],
    tags: [tag(first, 'rule-a')],
  }
  const { buckets, confirmed, related, byId } = indexCases([first, second], graph)
  assert.deepEqual(buckets.intent.get('a'), [first])
  assert.deepEqual(buckets.intent.get('b'), [first, second])
  assert.deepEqual([...buckets.capability.keys()], ['a', 'another'])
  assert.deepEqual(buckets.capability.get('a'), [first])
  assert.deepEqual(buckets.ontology.get('rule-a'), [first])
  assert.deepEqual(buckets.ontology.get('rule-b'), [first, second])
  assert.deepEqual(buckets.ontology.get('tool-a'), [first])
  assert.equal(buckets.ontology.has('unused'), false)
  assert.deepEqual(confirmed.get(turnKey(first)), graph.tags)
  assert.deepEqual(related.get(turnKey(first)), new Set(['rule-b', 'tool-a']))
  assert.deepEqual(related.get(turnKey(second)), new Set(['rule-b']))
  assert.equal(byId.get(caseKey('other', 'ask')), second)
  assert.equal(first.jobs.length, 4)
})

test('人工标注与推导分层，手工关系可双向追溯，但分类、别名与多跳关系不会扩散到无关案例', () => {
  const a = turn('s/a', '不要开发票，Download Invoice', 'b')
  const b = turn('s', 'Download invoice', 'a/b')
  const c = turn('c', '不要下载发票，但稍后请下载发票')
  c.intents = [intent('i', 'rule')]
  const graph: Ontology = {
    truncated: false,
    nodes: [
      { id: 'doc', name: '发票说明', type: 'document', source: 'tenant' },
      { id: 'other', name: '发票说明', type: 'document', source: 'platform' },
      { id: 'category', name: '开票', type: 'category', source: 'shared' },
      { id: 'process', name: '售后', type: 'process', source: 'manual' },
      { id: 'policy', name: '财务', type: 'policy', source: 'manual' },
      { id: 'download', name: 'download invoice', type: 'keyword', source: 'tenant' },
      { id: 'issue', name: '开发票', type: 'keyword', source: 'tenant' },
      { id: 'intent', name: '下载', type: 'intent', source: 'rule', ref: 'rule' },
      { id: 'zh', name: '下载发票', type: 'keyword', source: 'rule' },
    ],
    edges: [
      { id: '1', from: 'doc', to: 'category', type: 'belongsTo', source: 'tenant' },
      { id: '2', from: 'other', to: 'category', type: 'belongsTo', source: 'platform' },
      { id: '3', from: 'doc', to: 'download', type: 'hasKeyword', source: 'tenant' },
      { id: '4', from: 'doc', to: 'issue', type: 'hasKeyword', source: 'tenant' },
      { id: '5', from: 'process', to: 'doc', type: 'references', source: 'manual' },
      { id: '6', from: 'process', to: 'policy', type: 'requires', source: 'manual' },
      { id: '7', from: 'intent', to: 'zh', type: 'triggeredBy', source: 'rule' },
    ],
    tags: [tag(a, 'doc'), tag(a, 'deleted'), tag(b, 'process')],
  }
  const index = indexCases([a, b, c], graph)
  assert.notEqual(turnKey(a), turnKey(b))
  assert.equal(index.byId.size, 3)
  assert.deepEqual(index.confirmed.get(turnKey(a)), [tag(a, 'doc')])
  assert.deepEqual(index.related.get(turnKey(a)), new Set(['category', 'process', 'download']))
  assert.deepEqual(index.related.get(turnKey(b)), new Set(['doc', 'policy']))
  assert.deepEqual(index.related.get(turnKey(c)), new Set(['intent', 'zh']))
  assert.deepEqual(index.buckets.ontology.get('doc'), [a, b])
  assert.deepEqual(index.buckets.ontology.get('category'), [a])
  assert.deepEqual(index.buckets.ontology.get('download'), [a])
  for (const id of ['issue', 'other', 'deleted']) assert.equal(index.buckets.ontology.has(id), false)
})

test('按接收时的提示词和策略版本筛选，跨轮延迟结束、失败回退与重试按实际模型追溯', () => {
  const { session } = turn('s', '第一次')
  session.messages.push({ id: 'again', role: 'user', text: '第二次', createdAt: 2 })
  const events: EventRecord[] = []
  function event(traceId: string, type: string, data: EventRecord['data']) {
    events.push({
      id: 'event-' + events.length,
      sessionId: 's',
      tenantId: 'test',
      type,
      traceId,
      version: 1,
      time: events.length,
      data,
    })
  }
  event('one', 'message.received', { messageId: 'ask', promptVersion: 'p1', policyVersion: 'policy1' })
  event('one', 'model.failed', { modelId: 'offline' })
  event('two', 'message.received', { messageId: 'again', promptVersion: 'p2', policyVersion: 'policy1' })
  event('two', 'model.started', { modelId: 'never-completed' })
  event('two', 'model.completed', { modelId: 'unselected', routeDisposition: 'discarded' })
  event('two', 'model.completed', {
    modelId: 'fallback',
    promptVersion: 'not-from-input',
    policyVersion: 'wrong',
  })
  event('one', 'model.failed', { modelId: 'offline' })
  event('one', 'model.completed', { modelId: 'fallback' })
  const [recent, earlier] = buildTurns({ sessions: [session], tasks: [], events })
  const { buckets } = indexCases([recent, earlier])
  assert.deepEqual(
    [...buckets.prompt],
    [
      ['p2', [recent]],
      ['p1', [earlier]],
    ],
  )
  assert.deepEqual([...buckets.policy], [['policy1', [recent, earlier]]])
  assert.deepEqual(
    [...buckets.model],
    [
      ['fallback', [recent, earlier]],
      ['offline', [earlier]],
    ],
  )
  assert.equal(buckets.ontology.size, 0)
})

test('缺少引用时不按文本、意图类型、能力配置或模型展示名猜测，只保留可定位的轮次和明确标注', () => {
  const t = turn('s', '发票')
  t.intents = [intent('legacy')]
  t.events = [
    {
      id: 'e1',
      sessionId: 's',
      tenantId: 'test',
      type: 'message.received',
      traceId: 't',
      version: 1,
      time: 1,
      data: { promptVersion: 3, policyVersion: '' },
    },
    {
      id: 'e2',
      sessionId: 's',
      tenantId: 'test',
      type: 'model.completed',
      traceId: 't',
      version: 1,
      time: 2,
      data: { model: 'name only' },
    },
  ]
  const graph: Ontology = {
    truncated: true,
    nodes: [
      { id: 'tag', type: 'keyword', source: 'tenant', name: '发票' },
      { id: 'rule', type: 'intent', source: 'rule', ref: 'invoice.get', name: '发票' },
    ],
    edges: [],
  }
  const initial = indexCases([t], graph)
  assert.equal(initial.byId.get(turnKey(t)), t)
  for (const rows of Object.values(initial.buckets)) assert.equal(rows.size, 0)
  assert.equal(initial.related.size, 0)
  const tagged = indexCases([t], { ...graph, tags: [tag(t, 'tag')] })
  assert.deepEqual(tagged.buckets.ontology.get('tag'), [t])
  assert.deepEqual(tagged.confirmed.get(turnKey(t)), [tag(t, 'tag')])
  assert.equal(tagged.related.size, 0)
  assert.equal(indexCases([]).byId.size, 0)
})

test('跨层知识溯源只接受已完成的知识查询，文档实体、公开 ID 和租户或平台来源必须同时相符', () => {
  const graph: Ontology = {
    truncated: false,
    nodes: [
      { id: 'tenant-v2', ref: 'faq', name: '发票', type: 'document', source: 'tenant' },
      { id: 'platform-v1', ref: 'faq', name: '发票', type: 'document', source: 'platform' },
      { id: 'category', name: '发票', type: 'category', source: 'tenant' },
    ],
    edges: [{ id: 'edge', from: 'tenant-v2', to: 'category', source: 'tenant', type: 'belongsTo' }],
  }
  const source = { documentId: 'faq', documentEntityId: 'tenant-v2', source: { scope: 'tenant' } }
  const lookup = (sessionId: string, result: unknown, overrides: Partial<Task> = {}) => {
    const t = turn(sessionId, '发票')
    t.jobs = [{ ...job(sessionId, 'i', 'knowledge.query'), sessionId, result, ...overrides }]
    return t
  }
  const tenant = lookup('current', source)
  const platform = lookup('platform', {
    ...source,
    documentEntityId: 'platform-v1',
    source: { scope: 'platform' },
  })
  const failed = lookup('failed', source, { status: 'failed' })
  const invalid = [
    lookup('recreated', { ...source, documentEntityId: 'tenant-v1' }),
    lookup('wrong-source', { ...source, source: { scope: 'platform' } }),
    lookup('wrong-reference', { ...source, documentId: 'another' }),
    lookup('unscoped', { documentId: 'faq', documentEntityId: 'tenant-v2' }),
    lookup('legacy', { documentId: 'faq', source: source.source }),
    lookup('not-document', { ...source, documentEntityId: 'category' }),
    lookup('empty', undefined),
    failed,
    lookup('wrong-tool', source, { capabilityId: 'external.search' }),
  ]
  const { buckets, related } = indexCases([tenant, platform, ...invalid], graph)
  assert.deepEqual(buckets.ontology.get('tenant-v2'), [tenant])
  assert.deepEqual(buckets.ontology.get('category'), [tenant])
  assert.deepEqual(buckets.ontology.get('platform-v1'), [platform])
  assert.equal(related.size, 2)
  assert.ok(buckets.capability.get('knowledge.query')?.includes(failed))
})
