import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { exportVectors } from '../scripts/export-knowledge-vectors.ts'
import { makeIndex } from '../server/knowledgeIndex.ts'

test('显式离线嵌入只上传已给定的词表，不依赖结果顺序，编号重复整批作废', async (t) => {
  const sent: string[][] = []
  let duplicate = false
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { input } = JSON.parse(body) as { input: string[] }
    sent.push(input)
    const data = input
      .map((s, index) => ({ index: duplicate ? 0 : index, embedding: s === '靠岸' ? [0, 1] : [1, 0] }))
      .reverse()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const config = {
    endpoint: 'http://127.0.0.1:' + address.port + '/v1/embeddings',
    model: 'fixture',
    threshold: 0.95,
  }
  const words = ['出港', '离岸', '靠岸', '出港！']
  const pack = await exportVectors(words, config)
  assert.deepEqual(sent, [['出港', '离岸', '靠岸']])
  const index = makeIndex('tenant', pack)
  index.index(
    'a',
    { id: 'a', title: '出港', keywords: [], content: '航班信息' },
    { publishedAt: 1, freshnessAt: 1 },
  )
  assert.equal(index.search('离岸')[0]?.semantic?.cosine, 1)
  assert.deepEqual(index.search('靠岸'), [])
  assert.equal(sent.length, 1)
  duplicate = true
  await assert.rejects(exportVectors(words, config), /编号/)
  await assert.rejects(
    exportVectors(words, { ...config, endpoint: 'http://example.org/v1/embeddings' }),
    /HTTPS/,
  )
  assert.equal(sent.length, 2)
})
