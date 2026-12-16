import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { z } from 'zod'
import { createDirectory } from '../server/scim.ts'

const script = fileURLToPath(new URL('../sdk/directory-sync.mjs', import.meta.url))
const graphUser = {
  id: '12345678-1234-5678-9ABC-DEF012345678',
  userPrincipalName: 'test-one@example.invalid',
  displayName: '数据组测试员',
  accountEnabled: true,
}
const other = {
  ...graphUser,
  id: '12345678-1234-5678-9abc-def012345679',
  userPrincipalName: 'other@example.invalid',
}
const uuid = graphUser.id.toLowerCase()

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-directory-export-'))
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE accounts(id TEXT PRIMARY KEY,name TEXT,normalized TEXT UNIQUE,role TEXT,enabled INTEGER,salt TEXT,digest TEXT);
    CREATE TABLE logins(account_id TEXT);`)
  const revoked: string[] = []
  const path = '/t/demo-team/api/scim/v2'
  const service = createDirectory(db, {
    identify: () => ({ id: 'test', name: 'test', role: 'admin' }),
    userName: z.string().min(1).max(64),
    revoked: (id) => revoked.push(id),
  })
  const app = express()
  const history: { method: string; filter?: string; etag?: string; type?: string }[] = []
  let fault = ''
  let redirectHits = 0
  let token = ''
  app.use('/admin', express.json(), service.admin)
  app.use('/unexpected', (_, res) => {
    redirectHits++
    res.status(500).end()
  })
  app.use(
    path,
    (req, res, next) => {
      history.push({
        method: req.method,
        filter: String(req.query.filter ?? ''),
        etag: req.get('if-match'),
        type: req.get('content-type'),
      })
      if (fault === 'redirect') return res.redirect(307, '/unexpected')
      if (fault === 'error') return res.status(409).send(token)
      if (fault === 'ambiguous') return res.json({ Resources: [{ id: 'unrelated' }], totalResults: 2 })
      if (fault === 'stale' && req.method === 'PATCH')
        db.exec('UPDATE directory_members SET revision=revision+1')
      if (fault === 'oversized') return res.send('z'.repeat(128 * 1024 + 1))
      next()
    },
    service.scim,
  )
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const origin = 'http://127.0.0.1:' + addr.port
  const issued = await fetch(origin + '/admin', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'rotate', version: 0, role: 'agent' }),
  })
  assert.equal(issued.status, 200)
  token = (await issued.json()).token
  const file = join(dir, 'export'),
    tokenFile = join(dir, 'token')
  writeFileSync(tokenFile, token + '\n', { mode: 0o600 })
  const base = origin + path
  async function command(
    data: unknown,
    apply = false,
    options: { fail?: RegExp; baseUrl?: string; extra?: string[] } = {},
  ) {
    const ldif = typeof data === 'string' && !data.startsWith('[')
    writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 })
    const child = spawn(
      process.execPath,
      [
        script,
        '--format',
        ldif ? 'ldif' : 'graph',
        '--file',
        file,
        '--token-file',
        tokenFile,
        '--base-url',
        options.baseUrl ?? base,
        ...(apply ? ['--apply'] : []),
        ...(options.extra ?? []),
      ],
      { env: {}, timeout: 12000 },
    )
    let output = '',
      error = ''
    child.stdout.on('data', (part) => (output += part))
    child.stderr.on('data', (part) => (error += part))
    const [code] = await once(child, 'close')
    for (const secret of [
      token,
      tokenFile,
      uuid,
      graphUser.userPrincipalName,
      graphUser.displayName,
      'private-test',
    ])
      assert.ok(!(output + error).includes(secret))
    if (options.fail) {
      assert.equal(code, 1)
      assert.equal(output, '')
      assert.match(error, options.fail)
      return
    }
    assert.equal(code, 0, error)
    assert.equal(error, '')
    return JSON.parse(output)
  }
  const list = () =>
    db
      .prepare(
        'SELECT name,enabled,role,external_id,display_name FROM directory_members d JOIN accounts a ON a.id=d.account_id ORDER BY d.rowid',
      )
      .all()
      .map((row) => ({ ...row }))
  return {
    list,
    command,
    history,
    revoked,
    base,
    redirectHits: () => redirectHits,
    fault: (mode: string) => {
      fault = mode
    },
  }
}

test('Graph 默认仅预览，SCIM 新建与重放幂等，重命名、显示名和明确禁用通过版本化 PATCH，缺席用户不动', async (t) => {
  const { command, history, list, revoked } = await fixture(t)
  const input = { value: [{ ...graphUser, password: 'private-test', roles: ['admin'] }, other] }
  const preview = await command(input)
  assert.equal(preview.mode, 'preview')
  assert.equal(preview.create, 2)
  assert.equal(preview.applied, 0)
  assert.deepEqual(list(), [])
  assert.ok(history.every((r) => r.method === 'GET'))
  assert.deepEqual(
    history.slice(0, 2).map((r) => r.filter),
    ['externalId eq "' + uuid + '"', 'userName eq "' + graphUser.userPrincipalName + '"'],
  )
  assert.equal((await command(input, true)).applied, 2)
  assert.equal((await command(input, true)).unchanged, 2)
  assert.equal(history.filter((r) => r.method === 'POST').length, 2)
  const next = [
    {
      ...graphUser,
      userPrincipalName: 'changed@example.invalid',
      displayName: '新名称',
      accountEnabled: false,
    },
  ]
  assert.equal((await command(next)).update, 1)
  assert.equal(list()[0].enabled, 1)
  const applied = await command(next, true)
  assert.deepEqual(applied.actions[0].changes, ['userName', 'displayName', 'active'])
  assert.equal(revoked.length, 1)
  assert.deepEqual(list()[0], {
    name: 'changed@example.invalid',
    enabled: 0,
    role: 'agent',
    external_id: uuid,
    display_name: '新名称',
  })
  assert.equal(list()[1].enabled, 1)
  assert.equal((await command(next, true)).applied, 0)
  assert.equal(history.filter((r) => r.method === 'PATCH').length, 1)
  assert.equal(history.find((r) => r.method === 'PATCH')?.etag, 'W/"1"')
  assert.ok(history.filter((r) => r.method !== 'GET').every((r) => r.type === 'application/scim+json'))
})

test('LDIF 支持 UTF-8 中文折行与 AD 混合字节序，缺状态不复活旧成员，新成员默认停用', async (t) => {
  const { command, list } = await fixture(t)
  const guid = Buffer.from('78563412341278569abcdef012345678', 'hex').toString('base64')
  const cn = Buffer.from('研发小组').toString('base64')
  const ad = [
    'version: 1',
    '',
    '# directory export',
    'dn: uid=a,dc=example',
    'objectGUID;binary:: ' + guid,
    'sAMAccountName: team-a',
    'displayName:: ' + cn.slice(0, 5),
    ' ' + cn.slice(5),
    'userPassword: private-test',
  ].join('\r\n')
  const ldap = ['dn: uid=b,dc=example', 'entryUUID: ' + other.id, 'uid: team-b', 'cn: 业务组'].join('\n')
  const output = await command(ad + '\r\nuserAccountControl: 66050\r\n\r\n' + ldap, true)
  assert.equal(output.actions[1].statusSource, 'inactive-default')
  assert.deepEqual(list()[0], {
    name: 'team-a',
    enabled: 0,
    external_id: uuid,
    display_name: '研发小组',
    role: 'agent',
  })
  assert.equal(list()[1].enabled, 0)
  const kept = await command(ad + '\n\n' + ldap + '\nnsAccountLock: FALSE', true)
  assert.equal(kept.actions[0].statusSource, 'preserved')
  assert.equal(kept.actions[0].active, false)
  assert.equal(list()[1].enabled, 1)
  assert.equal((await command(ldap, true)).applied, 0)
  assert.equal(list()[1].enabled, 1)
  await command(ad + '\nuserAccountControl: 512\n\n' + ldap + '\nnsAccountLock: TRUE', true)
  assert.deepEqual(
    list().map((a) => a.enabled),
    [1, 0],
  )
})

test('目录数据无稳定标识、状态冲突、重复、分页、外部引用及容量异常均在网络前拒绝', async (t) => {
  const { command, history } = await fixture(t)
  const base = 'dn: uid=a\nentryUUID: ' + uuid + '\nuid: test\ncn: 测试\n'
  for (const source of [
    'dn: uid=a\nuid: a\ncn: Test',
    base + 'uid: b',
    base + 'changetype: delete',
    base + 'photo:< file:///private-test',
    base + 'displayName:: %%%',
    base + 'userAccountControl: invalid',
    base + 'nsAccountLock: FALSE\nuserAccountControl: 514',
    base + 'objectGUID: ' + other.id,
    [graphUser, { ...other, id: uuid }],
    [graphUser, { ...other, userPrincipalName: 'ＴEST-ONE@example.invalid' }],
    [{ ...graphUser, accountEnabled: 'false' }],
    { value: [graphUser], '@odata.nextLink': 'https://example.invalid' },
    Array(501).fill(graphUser),
    '#'.repeat(4 * 1024 * 1024 + 1),
  ])
    await command(source, true, {
      fail: /LDIF|目录|字段|禁用|重复|Graph|userAccountControl|entryUUID|分页|500|大小限制/,
    })
  const duplicate = JSON.stringify([graphUser]).replace(
    '"accountEnabled":true',
    '"accountEnabled":false,"account\\u0045nabled":true',
  )
  await command(duplicate, true, { fail: /重复字段/ })
  assert.equal(history.length, 0)
})

test('先核对全批登录名冲突，阻止部分误写，版本并发拒绝且无泄漏', async (t) => {
  const { command, list, fault } = await fixture(t)
  await command([graphUser], true)
  for (const name of [graphUser.userPrincipalName, graphUser.userPrincipalName.toUpperCase()]) {
    await command([other, { ...graphUser, id: 'different', userPrincipalName: name }], true, {
      fail: /登录名已属于另一账号/,
    })
    assert.equal(list().length, 1)
  }
  fault('stale')
  await command([{ ...graphUser, accountEnabled: false }], true, { fail: /HTTP 412.*已确认写入 0/ })
  assert.equal(list()[0].enabled, 1)
})

test('拒绝非回环明文、非法路径、任意重定向、响应超限与不唯一结果，错误无令牌或原文', async (t) => {
  const { command, list, history, base, fault, redirectHits } = await fixture(t)
  for (const baseUrl of [
    'http://example.invalid/api/scim/v2',
    base + '?q=private-test',
    base.replace('127.0.0.1', 'user:private-test@127.0.0.1'),
    base.replace('/api/', '/api/client/'),
    base + '/Users',
  ])
    await command([graphUser], true, { baseUrl, fail: /HTTPS/ })
  await command([graphUser], true, { extra: ['--token', 'private-test'], fail: /--token-file/ })
  assert.equal(history.length, 0)
  for (const [mode, fail] of [
    ['redirect', /重定向/],
    ['error', /HTTP 409/],
    ['oversized', /128 KiB/],
    ['ambiguous', /不唯一/],
  ] as const) {
    fault(mode)
    await command([graphUser], true, { fail })
  }
  assert.equal(redirectHits(), 0)
  assert.deepEqual(list(), [])
})
