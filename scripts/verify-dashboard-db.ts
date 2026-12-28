import { sqlConnection } from '../server/sqlConnection.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { metricIds } from '../dashboard.ts'
import { openLayoutDatabase } from '../server/dashboardSql.ts'

// Use an independent connection to confirm that exactly the four probe rows
// reached the database. Never clear a schema, a real tenant, or shared fixtures.
async function removeProbes(value: string, ids: string[]) {
  const { postgres: pg, options } = sqlConnection(value)
  const sql =
    'DELETE FROM servicecat_dashboard WHERE ' +
    (pg ? 'tenant_id IN ($1,$2) AND account_id IN ($3,$4)' : 'tenant_id IN (?,?) AND account_id IN (?,?)')
  if (pg) {
    const { Client } = await import('pg')
    const client = new Client({ ...options, connectionTimeoutMillis: 3000, statement_timeout: 5000 })
    await client.connect()
    try {
      return (await client.query(sql, ids)).rowCount
    } finally {
      await client.end()
    }
  }
  const { createConnection } = await import('mysql2/promise')
  const client = await createConnection({ ...options, connectTimeout: 3000 })
  try {
    const [result] = await client.execute({ sql, timeout: 5000 }, ids)
    return 'affectedRows' in result ? result.affectedRows : 0
  } finally {
    await client.end()
  }
}

test('个人大盘数据库并发写入、隔离和重连', async () => {
  const value = process.env.SERVICECAT_TEST_DASHBOARD_URL
  assert.ok(value, '请显式指定 SERVICECAT_TEST_DASHBOARD_URL 测试数据库')
  const one = 'probe-' + randomUUID()
  const two = 'probe-' + randomUUID()
  const alice = randomUUID()
  const bob = randomUUID()
  const database = await openLayoutDatabase(value)
  const url = new URL(value)
  const operator = JSON.stringify({ range: 'hour', metrics: ['active'] })
  const colleague = JSON.stringify({ range: 'hour', metrics: ['tasks'] })
  const otherTenant = JSON.stringify({ range: 'month', metrics: ['budget'] })
  async function exercise() {
    const first = database.forTenant(one)
    const second = database.forTenant(two)
    assert.equal(await first.read(alice, 'admin'), undefined)
    async function race(version: number) {
      const attempts = metricIds.map((id) =>
        JSON.stringify({ range: version ? 'week' : 'day', metrics: [id] }),
      )
      const accepted = await Promise.all(attempts.map((body) => first.write(alice, 'admin', version, body)))
      assert.equal(accepted.filter(Boolean).length, 1)
      const winner = { version: version + 1, body: attempts[accepted.indexOf(true)] }
      assert.deepEqual(await first.read(alice, 'admin'), winner)
      return winner
    }
    const original = await race(0)
    const changed = await race(1)
    assert.equal(await first.write(alice, 'admin', 0, original.body), false)
    assert.equal(await first.write(alice, 'admin', 1, original.body), false)
    assert.equal(await first.read(alice, 'operator'), undefined)
    assert.equal(await first.read(bob, 'admin'), undefined)
    assert.equal(await second.read(alice, 'admin'), undefined)
    assert.ok(await first.write(alice, 'operator', 0, operator))
    assert.ok(await first.write(bob, 'admin', 0, colleague))
    assert.ok(await second.write(alice, 'admin', 0, otherTenant))
    return changed
  }
  let removed
  try {
    const changed = await exercise().finally(database.close)
    const reopened = await openLayoutDatabase(value)
    try {
      const fresh = reopened.forTenant(one)
      assert.deepEqual(await fresh.read(alice, 'admin'), changed)
      assert.deepEqual(await fresh.read(alice, 'operator'), { version: 1, body: operator })
      assert.deepEqual(await fresh.read(bob, 'admin'), { version: 1, body: colleague })
      assert.deepEqual(await reopened.forTenant(two).read(alice, 'admin'), { version: 1, body: otherTenant })
    } finally {
      await reopened.close()
    }
  } finally {
    removed = await removeProbes(value, [one, two, alice, bob])
  }
  assert.equal(removed, 4)
  console.log({
    database: url.protocol === 'mysql:' ? 'MySQL' : 'PostgreSQL',
    concurrentWriters: metricIds.length,
    removed,
  })
})
