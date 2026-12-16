import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importOperations } from '../web/openapi.ts'

test('OpenAPI import resolves base URL and operation overrides without executing requests', () => {
  const operations = importOperations(
    JSON.stringify({
      openapi: '3.1.0',
      servers: [{ url: 'https://example.org/{base}/', variables: { base: { default: 'api' } } }],
      paths: {
        '/orders/{id}': {
          parameters: [{ name: 'id', required: true }],
          get: { operationId: 'orders.lookup', summary: '查询订单' },
          post: { servers: [{ url: 'https://other.example.org' }], summary: '更新订单' },
          delete: { summary: '删除订单' },
        },
        '/ref': { get: { $ref: 'https://example.org/other.json' } },
      },
    }),
  )
  assert.equal(operations.length, 3)
  assert.equal(operations[0].url, 'https://example.org/api/orders/{id}')
  assert.equal(operations[0].name, '查询订单')
  assert.deepEqual(operations[0].required, ['id'])
  assert.equal(operations[1].url, 'https://other.example.org/orders/{id}')
  assert.equal(operations[1].method, 'POST')
})

test('OpenAPI import reports invalid input and unsupported documents', () => {
  assert.throws(() => importOperations('{'), /JSON/)
  assert.throws(() => importOperations('{}'), /OpenAPI/)
  assert.throws(() => importOperations('{"openapi":"3.0.0","paths":{}}'), /GET/)
})

import { connectionError, flowError } from '../flowRules.ts'
import type { Flow } from '../shared.ts'

test('workflow editor prevents cycles, orphaned nodes, and multiple edges per branch', () => {
  const flow: Flow = {
    id: 'a',
    name: 'order',
    enabled: true,
    nodes: [
      { id: 'a', type: 'trigger', x: 0, y: 0, label: '触发', value: '*' },
      { id: 'b', type: 'condition', x: 0, y: 0, label: '条件', value: 'risk=high' },
      { id: 'c', type: 'reply', x: 0, y: 0, label: '回复', value: '你好' },
    ],
    edges: [{ id: 'e1', source: 'a', target: 'b' }],
  }
  assert.match(flowError(flow)!, /尚未连入/)
  flow.edges.push({ id: 'e2', source: 'b', target: 'c', branch: 'yes' })
  assert.match(flowError(flow)!, /两个分支/)
  const link = { id: 'e3', source: 'b', target: 'c' }
  assert.match(connectionError(flow, { ...link, branch: 'yes' })!, /已有连线/)
  assert.equal(connectionError(flow, { ...link, branch: 'no' }), undefined)
  assert.match(connectionError(flow, { id: 'e3', source: 'c', target: 'b' })!, /环路/)
  flow.edges.push({ ...link, branch: 'no' })
  assert.equal(flowError(flow), undefined)
  assert.match(flowError({ ...flow, nodes: [...flow.nodes, flow.nodes[2]] })!, /节点标识重复/)
  assert.match(flowError({ ...flow, edges: [...flow.edges, flow.edges[2]] })!, /连线标识重复/)
  flow.nodes.push({ ...flow.nodes[0], id: 'start2' })
  assert.match(flowError(flow)!, /触发意图/)
  flow.nodes.at(-1)!.value = 'unknown'
  flow.edges.push({ id: 'e4', source: 'start2', target: 'c' })
  assert.equal(flowError(flow), undefined)
})
