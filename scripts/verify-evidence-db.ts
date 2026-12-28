// Opt-in. Use only an empty local test database. No existing view is replaced.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { chromium, expect } from '@playwright/test'
import express from 'express'
import { sqlConnection } from '../server/sqlConnection.ts'
import { benchmark } from './bench-local.ts'

const digits = Array.from({ length: 11 }, (_, i) => 'SELECT ' + i + ' AS n').join(' UNION ALL ')
const fixture = `
  SELECT 'Batch-A' AS run_name, 'case-1' AS sample_id, 'fixture-private' AS user_text,
    'stock' AS intent, 'stock' AS expected_intent, 'ready' AS reply, 'ready' AS expected_reply,
    0 AS response_ms, 0 AS success, 'omit-me' AS internal_note
  UNION ALL SELECT 'Batch-A','case-2', NULL, 'order', 'stock', NULL, NULL, 24, 1, NULL
  UNION ALL SELECT 'batch-a','other', NULL, NULL, NULL, NULL, NULL, 1, 0, NULL
  UNION ALL SELECT 'invalid','bad', NULL,NULL,NULL,NULL,NULL,-1,0,NULL
  UNION ALL SELECT 'too-many','overflow', NULL,NULL,NULL,NULL,NULL,1,0,NULL
    FROM (${digits}) a CROSS JOIN (${digits}) b CROSS JOIN (${digits}) c`

async function openFixture(source: string) {
  const { postgres, options } = sqlConnection(source)
  assert.equal(options.host, '127.0.0.1', 'Use a disposable loopback database')
  if (postgres) {
    const { Client } = await import('pg')
    const db = new Client({ ...options, connectionTimeoutMillis: 3000, statement_timeout: 10000 })
    await db.connect()
    return {
      view: 'public.servicecat_evidence',
      query: (sql: string) => db.query(sql),
      close: () => db.end(),
    }
  }
  const { createConnection } = await import('mysql2/promise')
  const db = await createConnection({ ...options, connectTimeout: 3000 })
  return {
    view: 'servicecat_evidence',
    query: (sql: string) => db.query({ sql, timeout: 10000 }),
    close: () => db.end(),
  }
}

test('从独立测试视图演练、写入一次、重放及在浏览器核对租户批次', async (t) => {
  const source = process.env.SERVICECAT_TEST_EVIDENCE_DB_URL
  assert.ok(source, '请显式设置 SERVICECAT_TEST_EVIDENCE_DB_URL')
  const db = await openFixture(source).catch(() => {
    throw Error('请检查本机临时数据库和测试权限')
  })
  try {
    await db.query('CREATE VIEW ' + db.view + ' AS ' + fixture)
  } catch {
    await db.close()
    throw Error('无法创建测试视图或同名对象已存在，未尝试替换或删除')
  }
  t.after(async () => {
    try {
      await db.query('DROP VIEW ' + db.view)
    } finally {
      await db.close()
    }
  })
  const dir = mkdtempSync(join(tmpdir(), 'sc-import-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'key')
  await benchmark(async ({ app, cookie, origin, get }) => {
    app.use(express.static('dist'))
    app.get('/t/:slug/studio', (_req, res) => res.sendFile(resolve('dist/index.html')))
    const slug = 'import-qa'
    const password = randomUUID()
    const created = await fetch(origin + '/api/tenants', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ slug, name: '导入测试', password }),
    })
    assert.equal(created.status, 201)
    await created.json()
    const browser = await chromium.launch({
      channel: process.env.PW_CHANNEL || 'chrome',
      args: ['--no-proxy-server'],
    })
    try {
      const page = await browser.newPage({ baseURL: origin })
      page.setDefaultTimeout(10000)
      const root = '/t/' + slug
      const path = root + '/api/evidence'
      assert.ok(
        (await page.request.post(root + '/api/auth/login', { data: { name: 'admin', password } })).ok(),
      )
      await page.goto(root + '/studio#evaluations?tab=evidence')
      await page.getByRole('button', { name: '数据接入', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '数据接入' })
      await dialog.getByRole('button', { name: '生成写入密钥' }).click()
      const key = await dialog.locator('.ev-code code').filter({ hasText: /^ev_/ }).innerText()
      writeFileSync(file, key, { mode: 0o600 })
      const target = ['--apply', '--port', new URL(origin).port, '--tenant', slug, '--token-file', file]
      async function cli(batch: string, flags: string[] = [], failure = false) {
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', 'scripts/import-evidence-db.ts', '--run', batch, ...flags],
          {
            env: { ...process.env, SERVICECAT_EVIDENCE_DB_URL: source },
            timeout: 20000,
          },
        )
        let stdout = '',
          stderr = ''
        child.stdout.on('data', (chunk) => (stdout += chunk))
        child.stderr.on('data', (chunk) => (stderr += chunk))
        const code = await new Promise<number | null>((done, reject) => {
          child.on('error', reject)
          child.on('close', done)
        })
        for (const privateValue of [key, source!, 'fixture-private', 'omit-me', 'case-1', 'Batch-A']) {
          assert.ok(!(stdout + stderr).includes(privateValue), '输出包含敏感数据')
        }
        assert.equal(code, failure ? 1 : 0, 'CLI 返回状态异常')
        return failure ? stderr : JSON.parse(stdout)
      }
      assert.deepEqual(await cli('Batch-A'), { dryRun: true, rows: 2, samples: 2 })
      assert.match(await cli('too-many', target, true), /1000/)
      assert.match(await cli('invalid', target, true), /解析失败/)
      assert.match(await cli('Batch-A', [...target, '--base-url', 'https://example.invalid'], true), /--run/)
      const paths: string[] = []
      const redirect = createServer((req, res) => {
        paths.push(req.url!)
        if (req.url === '/unexpected') return res.writeHead(400).end()
        res.writeHead(307, { location: '/unexpected' }).end()
      }).listen(0, '127.0.0.1')
      try {
        await once(redirect, 'listening')
        const address = redirect.address()
        assert.ok(address && typeof address !== 'string')
        assert.match(await cli('Batch-A', target.with(2, String(address.port)), true), /写入未确认/)
        assert.deepEqual(paths, [path + '/ingest'])
      } finally {
        redirect.closeAllConnections()
        redirect.close()
      }
      assert.deepEqual((await (await page.request.get(path)).json()).runs, [])
      assert.deepEqual(await cli('Batch-A', target), {
        dryRun: false,
        rows: 2,
        samples: 2,
        added: 2,
        updated: 0,
        unchanged: 0,
      })
      assert.deepEqual(await cli('Batch-A', target), {
        dryRun: false,
        rows: 2,
        samples: 2,
        added: 0,
        updated: 0,
        unchanged: 2,
      })
      assert.deepEqual((await (await get('/api/evidence')).json()).runs, [])
      const report = await (await page.request.get(path + '/report?run=Batch-A')).json()
      assert.equal(report.a.length, 2)
      assert.equal(report.a[0].data.success, false)
      assert.equal(report.a[0].data.responseMs, 0)
      assert.ok(!JSON.stringify(report).includes('omit-me'))
      await page.reload()
      await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue('Batch-A')
      await expect(page.locator('.ev-run-caption').first()).toHaveText('Batch-A · 2 条样本')
      await page.getByRole('button', { name: '数据接入', exact: true }).click()
      await dialog.getByRole('button', { name: '停用写入' }).click()
      await dialog.getByRole('button', { name: '确认操作' }).click()
      await expect(dialog.getByRole('button', { name: '生成写入密钥' })).toBeVisible()
      assert.match(await cli('Batch-A', target, true), /HTTP 401/)
    } finally {
      await browser.close()
    }
  })
})
