import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { TokensReport } from '../usage.ts'
import { credential, environment } from './httpFixture.ts'

type Workspace = Awaited<ReturnType<typeof environment>>
const current = '/usage/tokens'
const all = current + '?scope=all'

async function tenant(env: Workspace, slug: string, name: string) {
  const password = credential()
  await env.admin.call('/tenants', { slug, name, password }, 201)
  const client = env.browser(false, slug)
  const login = () => client.call('/auth/login', { name: 'admin', password })
  await login()
  return { slug, name, password, client, login }
}

test('平台管理员可读全租户，租户管理员只可读本租户，运营、员工和客户不可读', async (t) => {
  const env = await environment(t)
  const { admin, browser, account, guest } = env
  const { client, slug } = await tenant(env, 'garden', '花园')
  for (const user of [admin, client]) {
    const report = await user.call(current)
    assert.deepEqual(report.rows, [])
    assert.equal(report.tenants, undefined)
    assert.deepEqual(await user.call(current + '?scope=current'), report)
    for (const scope of ['', 'default', 'garden', 'ALL', 'all&scope=current']) {
      await user.call(current + '?scope=' + scope, undefined, 400)
    }
  }
  const response = await admin.download('/api' + all)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual((await response.json()).tenants, [
    { id: 'default', name: env.store.state.settings.workspace },
    { id: slug, name: '花园' },
  ])
  await client.call(all, undefined, 403)
  const operator = browser(false, slug)
  const auth = { name: 'staff', password: credential() }
  await client.call('/auth/users', { ...auth, role: 'operator' }, 201)
  await operator.call('/auth/login', auth)
  for (const user of [operator, await account('operator'), await account('agent'), guest]) {
    for (const route of [current, current + '?scope=current', all]) await user.call(route, undefined, 403)
  }
  await browser().call(all, undefined, 401)
  await browser(false, slug).call(all, undefined, 401)
})

// Use the loopback pairing API to produce a real model.completed event with the
// same model ID and scene in independent workspaces. No model provider is called.
async function pair(env: Workspace, org: Awaited<ReturnType<typeof tenant>>, prompt: string) {
  const context = 'quality/release'
  const { code, id } = await org.client.call('/copilot/pair', { prompt, context, lang: 'zh-CN' })
  const health = await env.admin.download('/api/health')
  await health.json()
  const url = new URL('/t/' + org.slug + '/api/copilot/bridge', health.url)
  async function send(body: unknown) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + code },
      body: JSON.stringify(body),
    })
    assert.equal(res.status, 200)
    return res.json()
  }
  assert.equal((await send({ action: 'read' })).prompt, prompt)
  const summary = '请先核对内部抽检规则' + org.name
  assert.deepEqual(await send({ action: 'propose', proposal: { target: 'guide', summary, changes: [] } }), {
    ok: true,
  })
  const { usage } = await org.client.call('/copilot/status', { id })
  assert.ok(usage.total > 0)
  return { privateFields: [id, code, prompt, summary, context], total: usage.total as number }
}

test('相同模型 ID 的用量按租户分别统计，跨租户报表不包含输入、提案、凭据或模型配置', async (t) => {
  const env = await environment(t)
  const alpha = await tenant(env, 'alpha', '甲店')
  const beta = await tenant(env, 'beta', '乙店')
  const model = {
    name: '内部测试连接',
    baseUrl: 'http://127.0.0.1:1/v1',
    model: 'private-config',
    provider: 'openai',
    apiKey: credential(),
    active: false,
  }
  await alpha.client.call('/models', model, 201)
  const a = await pair(env, alpha, '甲店的私有问题')
  const b = await pair(env, beta, '请检查乙店的特殊抽检规则并解释如何执行下一轮抽检')
  const c = await pair(env, beta, '继续核对乙店的内部备注')
  env.store.emit('model.completed', 'only-platform-session', {
    modelId: 'internal-chat',
    model: 'chat-model',
    inputTokens: 7,
    outputTokens: 3,
  })
  env.store.save()
  const platform: TokensReport = await env.admin.call(current)
  assert.equal(platform.rows.length, 1)
  assert.equal(platform.rows[0].total, 10)
  assert.equal(platform.rows[0].tenantId, undefined)
  const combined: TokensReport = await env.admin.call(all)
  const encoded = JSON.stringify(combined)
  for (const privateValue of [
    alpha.password,
    beta.password,
    model.name,
    model.baseUrl,
    model.model,
    model.apiKey,
    'only-platform-session',
    ...a.privateFields,
    ...b.privateFields,
    ...c.privateFields,
  ]) {
    assert.ok(!encoded.includes(privateValue))
  }
  const rows = platform.rows.map((row) => ({ ...row, tenantId: 'default' }))
  for (const [org, count, total] of [
    [alpha, 1, a.total],
    [beta, 2, b.total + c.total],
  ] as const) {
    const report: TokensReport = await org.client.call(current)
    assert.deepEqual(await org.client.call(current + '?scope=current'), report)
    assert.equal(report.tenants, undefined)
    assert.ok(
      report.rows.every(
        (r) =>
          r.tenantId === undefined &&
          r.id === 'personal-token-plan' &&
          r.scene === 'copilot' &&
          r.local === r.count,
      ),
    )
    assert.equal(
      report.rows.reduce((n, r) => n + r.count, 0),
      count,
    )
    assert.equal(
      report.rows.reduce((n, r) => n + r.total, 0),
      total,
    )
    rows.push(...report.rows.map((row) => ({ ...row, tenantId: org.slug })))
  }
  assert.deepEqual(combined, {
    ...platform,
    tenants: [
      { id: 'default', name: env.store.state.settings.workspace },
      { id: alpha.slug, name: alpha.name },
      { id: beta.slug, name: beta.name },
    ],
    rows,
  })
  await env.reopenWorkspace()
  assert.deepEqual(await env.admin.call(all), combined)
})

test('停用租户仍可只读汇总，旧库不迁移且服务重启和重新启用不重复累计', async (t) => {
  const env = await environment(t)
  const org = await tenant(env, 'archive', '旧名称')
  await pair(env, org, '为存档租户核对历史抽检')
  const expected: TokensReport = await org.client.call(current)
  assert.equal(expected.rows[0].count, 1)
  const route = '/tenants/' + org.slug
  await env.admin.call(route, { enabled: false }, 200, 'PATCH')
  await env.admin.call(route, { name: '归档店' }, 200, 'PATCH')
  const path = join(env.dir, 'tenants', org.slug, 'studio.sqlite')
  const digest = () => createHash('sha256').update(readFileSync(path)).digest('hex')
  async function checkReadOnly() {
    const before = digest()
    const report: TokensReport = await env.admin.call(all)
    assert.deepEqual(
      report.rows,
      expected.rows.map((r) => ({ ...r, tenantId: org.slug })),
    )
    assert.deepEqual(
      report.tenants?.find((t) => t.id === org.slug),
      { id: org.slug, name: '归档店' },
    )
    assert.equal(digest(), before)
    await org.client.call(current, undefined, 404)
  }
  await checkReadOnly()
  // Recreate the archive of a workspace last started before daily buckets existed.
  const legacy = new DatabaseSync(path)
  try {
    legacy.exec('DROP TABLE token_usage')
  } finally {
    legacy.close()
  }
  await checkReadOnly()
  await env.reopenWorkspace()
  await checkReadOnly()
  const archive = new DatabaseSync(path, { readOnly: true })
  try {
    assert.deepEqual(archive.prepare('PRAGMA table_info(token_usage)').all(), [])
  } finally {
    archive.close()
  }
  await env.admin.call(route, { enabled: true }, 200, 'PATCH')
  await org.client.call(current, undefined, 401)
  await org.login()
  assert.deepEqual(await org.client.call(current), expected)
  assert.deepEqual(
    (await env.admin.call(all)).rows,
    expected.rows.map((r) => ({ ...r, tenantId: org.slug })),
  )
})

test('停用租户归档暂不可读时拒绝返回不完整总量，文件恢复后无需重启即可查询', async (t) => {
  const env = await environment(t)
  const org = await tenant(env, 'offline', '离线归档')
  await pair(env, org, '核对离线归档的历史用量')
  await env.admin.call('/tenants/' + org.slug, { enabled: false }, 200, 'PATCH')
  const before: TokensReport = await env.admin.call(all)
  assert.equal(before.rows[0].tenantId, org.slug)
  const path = join(env.dir, 'tenants', org.slug, 'studio.sqlite')
  async function unavailable() {
    assert.deepEqual(await env.admin.call(all, undefined, 503), {
      error: '租户用量暂不可用，请检查各租户数据库后重试',
    })
    assert.deepEqual((await env.admin.call(current)).rows, [])
    await org.client.call(current, undefined, 404)
  }
  renameSync(path, path + '.offline')
  try {
    await unavailable()
    assert.equal(existsSync(path), false)
    // SQLite accepts a zero-byte file as an empty database. This is not an
    // empty tenant: its previously persisted measurements are unavailable.
    writeFileSync(path, '', { flag: 'wx' })
    await unavailable()
    assert.equal(readFileSync(path).byteLength, 0)
  } finally {
    renameSync(path + '.offline', path)
  }
  assert.deepEqual(await env.admin.call(all), before)
})
