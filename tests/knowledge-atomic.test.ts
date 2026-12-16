import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { environment } from './httpFixture.ts'
import type { DocumentEntry } from '../knowledge.ts'

const article = { title: '质保', content: '保修一年', keywords: [], publish: true }
const path = '/knowledge/tenant/documents/terms'
for (const action of ['save', 'publish', 'withdraw', 'delete']) {
  test('知识 ' + action + ' 拒绝版本检查后抢先提交的新稿，保留已生效回答和新稿', async (t) => {
    const { admin, dir } = await environment(t)
    await admin.call(path, article, 200, 'PUT')
    const { revision, liveRevision } = (await admin.call('/knowledge')).tenant[0]
    const file = 'tenant-knowledge.sqlite'
    const peer = new DatabaseSync(join(dir, file))
    t.after(() => peer.close())
    const exec = DatabaseSync.prototype.exec
    let intervened = false
    t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (!intervened && sql === 'BEGIN IMMEDIATE' && this.location()?.endsWith('/' + file)) {
        peer.exec(
          "UPDATE articles SET draft=json_set(draft,'$.content','保修三年'),updatedAt=updatedAt+1 WHERE id='terms'",
        )
        intervened = true
      }
      return exec.call(this, sql)
    })
    if (action === 'withdraw') await admin.call(path + '/withdraw', { revision }, 409)
    else if (action === 'delete') await admin.call(path, { revision }, 409, 'DELETE')
    else
      await admin.call(
        path,
        { ...article, revision, publish: action === 'publish', content: '保修两年' },
        409,
        'PUT',
      )
    assert.ok(intervened)
    const next: DocumentEntry = (await admin.call('/knowledge')).tenant[0]
    assert.equal(next.liveRevision, liveRevision)
    assert.equal(next.content, '保修三年')
    assert.equal(next.live?.content, article.content)
    assert.notEqual(next.revision, revision)
    await admin.call(path, { ...article, revision: next.revision }, 200, 'PUT')
  })
}
test('即使同毫秒删除重建且同名同文，旧审核凭据也不能修改新实体', async (t) => {
  const { admin } = await environment(t)
  const time = Date.now()
  t.mock.method(Date, 'now', () => time)
  await admin.call(path, article, 200, 'PUT')
  const old: DocumentEntry = (await admin.call('/knowledge')).tenant[0]
  await admin.call(path, { revision: old.revision }, 200, 'DELETE')
  await admin.call(path, article, 200, 'PUT')
  const current: DocumentEntry = (await admin.call('/knowledge')).tenant[0]
  assert.notEqual(current.entityId, old.entityId)
  assert.equal(current.publishedAt, old.publishedAt)
  await admin.call(path, { revision: old.revision }, 409, 'DELETE')
  assert.deepEqual((await admin.call('/knowledge')).tenant[0], current)
})
