import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createServer } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { copilotSchema } from '../copilot.ts'
import { environment } from './httpFixture.ts'

const plugin = new URL('../sdk/servicecat-assistant/', import.meta.url)
const input = { prompt: '把上线门槛改为 50 条，请先给我预览。', lang: 'zh-CN', context: '策略上线' }
const draft = {
  target: 'release',
  changes: [{ key: 'minSamples', value: '50' }],
  summary: '上线前需要至少 50 条样本。',
}
const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64url')
const bridgePath = '/api/copilot/bridge'
const maxBytes = 512 * 1024
const invalidResponse = '配对无效、连接失败或响应格式错误，请检查工作台并重新配对。'

function paddedFrame(data: unknown, size: number) {
  const json = Buffer.from(JSON.stringify(data))
  return Buffer.concat([json, Buffer.alloc(size - json.length, 0x20)])
}

async function pluginClient(t: TestContext, trustedOrigin?: string, cert?: string) {
  const proc = spawn(process.execPath, [fileURLToPath(new URL('bridge.mjs', plugin))], {
    env: { SERVICECAT_TRUSTED_ORIGIN: trustedOrigin, NODE_EXTRA_CA_CERTS: cert },
    stdio: 'pipe',
  })
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
  let stderr = ''
  proc.stderr.setEncoding('utf8').on('data', (s) => {
    stderr += s
  })
  t.after(async () => {
    if (proc.exitCode === null) {
      const closed = once(proc, 'close')
      proc.stdin.end()
      await closed
    }
    assert.equal(proc.exitCode, 0)
    assert.equal(stderr, '')
  })
  let id = 0
  const write = (data: Buffer | string) => proc.stdin.write(data)
  const send = (data: object) => write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
  async function receive() {
    const { value, done } = await lines.next()
    assert.ok(!done)
    return JSON.parse(value)
  }
  async function rpc(method: string, params: unknown) {
    send({ id: ++id, method, params })
    const message = await receive()
    assert.equal(message.id, id)
    assert.equal(message.error, undefined)
    return message.result
  }
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  })
  assert.equal(init.protocolVersion, '2025-06-18')
  send({ method: 'notifications/initialized' })
  const { tools } = await rpc('tools/list', {})
  assert.deepEqual(
    tools.map((tool: { name: string }) => tool.name),
    ['read_request', 'propose'],
  )
  const call = async (name: string, args: object, fail = false) => {
    const result = await rpc('tools/call', { name, arguments: args })
    assert.equal(!!result.isError, fail)
    const text = result.content[0].text
    return fail ? text : JSON.parse(text)
  }
  const read = (pairing: string, fail = false) => call('read_request', { pairing }, fail)
  const propose = (handle: string, proposal: unknown, fail = false) =>
    call('propose', { handle, proposal }, fail)
  return { read, propose, call, send, write, receive, rpc }
}

async function mock(t: TestContext) {
  const code = randomBytes(32).toString('base64url')
  const seen: { url: string; body: unknown; method: string; authorized: boolean }[] = []
  let response: unknown = input,
    status = 200
  let chunks: Buffer[] | undefined
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    const data = JSON.parse(body)
    seen.push({
      url: req.url!,
      method: req.method!,
      authorized: req.headers.authorization === 'Bearer ' + code,
      body: data,
    })
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json')
    if (status === 302) res.setHeader('Location', '/should-never-follow')
    if (chunks) {
      for (const chunk of chunks) res.write(chunk)
      assert.equal(res.hasHeader('Content-Length'), false)
      res.end()
      return
    }
    res.end(JSON.stringify(data.action === 'read' ? response : { ok: true }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = 'http://127.0.0.1:' + address.port
  const pair = (base = origin + bridgePath, token = code) => encode({ base, code: token })
  return {
    origin,
    code,
    pair,
    seen,
    respond: (data: unknown, s = 200) => {
      chunks = undefined
      response = data
      status = s
    },
    stream: (...parts: Buffer[]) => {
      chunks = parts
      status = 200
    },
  }
}

test('真人命令只配对 stdio 工具，打开插件和列举工具不发送请求', async (t) => {
  const read = (path: string) => readFileSync(new URL(path, plugin), 'utf8')
  assert.equal(JSON.parse(read('.claude-plugin/plugin.json')).name, 'servicecat')
  assert.deepEqual(JSON.parse(read('.mcp.json')).mcpServers.servicecat, {
    command: 'node',
    args: ['${CLAUDE_PLUGIN_ROOT}/bridge.mjs'],
    env: { ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '' },
  })
  const skill = read('skills/configure/SKILL.md')
  assert.match(skill, /^disable-model-invocation: true$/m)
  assert.doesNotMatch(skill, /!\x60|allowed-tools:/)
  const { pair, seen, origin } = await mock(t)
  const client = await pluginClient(t)
  const endpoint = '/t/store-1' + bridgePath
  const pairing = pair(origin.replace('127.0.0.1', 'localhost') + endpoint)
  client.send({ method: 'tools/call', params: { name: 'read_request', arguments: { pairing } } })
  await client.propose('unpaired', draft, true)
  assert.equal(seen.length, 0)
  const { handle, ...request } = await client.read(pairing)
  assert.deepEqual(request, input)
  assert.ok(handle)
  assert.deepEqual(await client.propose(handle, draft), { ok: true })
  await client.propose(handle, draft, true)
  assert.deepEqual(seen, [
    { url: endpoint, body: { action: 'read' }, method: 'POST', authorized: true },
    { url: endpoint, body: { action: 'propose', proposal: draft }, method: 'POST', authorized: true },
  ])
})

test('stdio 丢弃损坏的 UTF-8、错误 JSON 和无效 id，未知方法和工具均不触发请求或回显参数', async (t) => {
  const { pair, seen, code } = await mock(t)
  const client = await pluginClient(t)
  const params = { name: 'read_request', arguments: { pairing: pair() } }
  const request = { jsonrpc: '2.0', id: 'invalid', method: 'tools/call', params }
  // Lossy decoding would turn this back into a valid, executable request.
  client.write(Buffer.from(JSON.stringify(request).slice(0, -1) + ',"ignored":"'))
  client.write(Buffer.from([0xff]))
  client.write('"}\n' + JSON.stringify(request).slice(0, -1) + '\n')
  client.send({ ...request, jsonrpc: '1.0' })
  for (const id of [null, true, Number.MAX_SAFE_INTEGER + 1, 1.5]) client.send({ ...request, id })
  client.send({ id: 'unknown', method: 'private/' + code, params })
  assert.deepEqual(await client.receive(), {
    jsonrpc: '2.0',
    id: 'unknown',
    error: { code: -32601, message: 'Method not found' },
  })
  assert.equal(await client.call('other', params.arguments, true), invalidResponse)
  assert.equal(await client.call('read_request', { ...params.arguments, token: code }, true), invalidResponse)
  assert.deepEqual(await client.rpc('ping', {}), {})
  assert.equal(seen.length, 0)
  const { handle, ...requestData } = await client.read(pair())
  assert.deepEqual(requestData, input)
  assert.deepEqual(await client.propose(handle, draft), { ok: true })
  assert.equal(seen.length, 2)
})

test('stdio 按字节接受 512 KiB 整行，超出一字节整行丢弃，紧邻下一条可正常执行', async (t) => {
  const { pair, seen } = await mock(t)
  const client = await pluginClient(t)
  const request = {
    jsonrpc: '2.0',
    id: '门槛',
    method: 'tools/call',
    params: { name: 'read_request', arguments: { pairing: pair() } },
  }
  const frame = paddedFrame(request, maxBytes)
  // The first write stops inside a multibyte character. The second frame
  // contains the same valid JSON with one additional space before its LF.
  const split = frame.indexOf('门') + 1
  client.write(frame.subarray(0, split))
  client.write(frame.subarray(split))
  client.write('\n')
  client.write(frame)
  client.write(' \n{"jsonrpc":"2.0","id":0,"method":"ping"}\n')
  const first = await client.receive()
  assert.equal(first.id, request.id)
  const { handle, ...requestData } = JSON.parse(first.result.content[0].text)
  assert.deepEqual(requestData, input)
  assert.deepEqual(await client.receive(), {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32600, message: 'Request too large' },
  })
  assert.deepEqual(await client.receive(), { jsonrpc: '2.0', id: 0, result: {} })
  assert.equal(seen.length, 1)
  assert.deepEqual(await client.propose(handle, draft), { ok: true })
})

test('工作台无长度响应按累计字节限流，拒绝损坏的 UTF-8、JSON 和伪成功，不泄露上游正文', async (t) => {
  const { pair, seen, stream, respond, code } = await mock(t)
  const client = await pluginClient(t)
  const pairing = pair()
  const exact = paddedFrame({ ...input, private: code }, maxBytes)
  const split = exact.indexOf('把') + 1
  stream(exact.subarray(0, split), exact.subarray(split))
  const { handle, ...request } = await client.read(pairing)
  assert.deepEqual(request, input)

  stream(exact, Buffer.from(' '))
  assert.equal(await client.read(pairing, true), invalidResponse)
  stream(Buffer.from(JSON.stringify({ ...input, private: code }).slice(0, -1)))
  assert.equal(await client.read(pairing, true), invalidResponse)
  stream(
    Buffer.from('{"private":"' + code),
    Buffer.from([0xff]),
    Buffer.from('",' + JSON.stringify(input).slice(1)),
  )
  assert.equal(await client.read(pairing, true), invalidResponse)

  stream(Buffer.from(JSON.stringify({ ok: 'true', debug: pairing })))
  assert.equal(await client.propose(handle, draft, true), invalidResponse)
  respond(input)
  assert.match(await client.propose(handle, draft, true), /本次会话/)
  assert.equal(seen.length, 5)
  const next = await client.read(pairing)
  assert.notEqual(next.handle, handle)
  assert.deepEqual(await client.propose(next.handle, draft), { ok: true })
  assert.equal(seen.length, 7)
})

test('工作台请求字段及凭据校验失败不分配句柄，最多保留八个，重新初始化清空旧句柄', async (t) => {
  const { pair, seen, respond, code } = await mock(t)
  const client = await pluginClient(t)
  const pairing = pair()
  for (const invalid of [
    null,
    { prompt: '   ' },
    { prompt: '字'.repeat(1201) },
    { context: '页'.repeat(161) },
    { context: null },
    { lang: ['zh-CN'] },
    { lang: 'unknown' },
    { prompt: pairing },
    { prompt: 'https://open.feishu.cn/open-apis/bot/v2/hook/' + code.slice(0, 12) },
  ]) {
    respond(invalid && { ...input, ...invalid })
    const error = await client.read(pairing, true)
    assert.ok(error === invalidResponse || error.startsWith('内容疑似包含凭据'))
    assert.ok(!error.includes(pairing) && !error.includes(code.slice(0, 12)))
  }
  const boundary = { prompt: '字'.repeat(1200), context: '页'.repeat(160), lang: 'en' }
  respond(boundary)
  const handles: string[] = []
  for (let i = 0; i < 9; i++) {
    const { handle, ...request } = await client.read(pairing)
    assert.deepEqual(request, boundary)
    handles.push(handle)
  }
  assert.equal(new Set(handles).size, 9)
  const before = seen.length
  assert.match(await client.propose(handles[0], draft, true), /本次会话/)
  assert.deepEqual(await client.propose(handles[1], draft), { ok: true })
  const init = await client.rpc('initialize', { protocolVersion: 'unsupported' })
  assert.equal(init.protocolVersion, '2025-11-25')
  for (const handle of handles.slice(2)) assert.match(await client.propose(handle, draft, true), /本次会话/)
  assert.equal(seen.length, before + 1)
})

test('固定地址及路径，拒绝不可信来源、附加参数和重定向，不回显凭据或错误页', async (t) => {
  const { pair, code, origin, seen, respond } = await mock(t)
  const client = await pluginClient(t, origin.replace('http:', 'https:'))
  const base = origin + bridgePath
  const bad = [
    'not-data; echo test',
    'a',
    Buffer.from([0xff]).toString('base64url'),
    Buffer.from('{"code":"' + code).toString('base64url'),
    encode({ base: null, code }),
    encode({ base, code: 123 }),
    pair() + '=',
    encode({ base, code, origin }),
    pair(base, 'x'),
    pair(base, 'sk-sp-' + 'x'.repeat(37)),
    pair(origin + '/x/..' + bridgePath),
    pair(base + '?query=1'),
    pair(base + '#target'),
    pair(base + '/extra'),
    pair(origin + '/t/a' + bridgePath),
    pair(origin + '/api/copilot/pair'),
    pair(origin.replace('http://', 'http://u:p@') + bridgePath),
    pair('http://localhost' + bridgePath),
    pair(origin.replace('127.0.0.1', '127.1') + bridgePath),
    pair(origin.replace('http://127.0.0.1', 'https://localhost') + bridgePath),
  ]
  for (const value of bad) {
    const error = await client.read(value, true)
    assert.ok(!error.includes(value) && !error.includes(code))
  }
  assert.equal(seen.length, 0)
  for (const [body, status] of [
    [{ error: code }, 302],
    [{ error: code }, 401],
    [{ ...input, prompt: code }, 200],
    [{ ...input, context: 'password=private-data' }, 200],
    [{ ...input, prompt: 'sk-sp-x.private-data.fixture' }, 200],
    [{ ...input, prompt: 'x'.repeat(524289) }, 200],
  ] as const) {
    respond(body, status)
    const error = await client.read(pair(), true)
    assert.ok(!error.includes(code) && !error.includes('private-data'))
  }
  assert.equal(seen.length, 6)
  assert.ok(seen.every((e) => e.url === bridgePath))
})

test('建议只允许目标内的字段，与工作台校验兼容，跨会话句柄和敏感内容不会外发', async (t) => {
  const { pair, seen, code } = await mock(t)
  const a = await pluginClient(t)
  const b = await pluginClient(t)
  const { handle } = await a.read(pair())
  await b.propose(handle, draft, true)
  const change = (key: string, value: unknown) => ({ ...draft, changes: [{ key, value }] })
  for (const proposal of [
    change('minSamples', 1),
    change('minSamples', '0'),
    change('minSamples', '1e3'),
    change('minSamples', '01'),
    change('minImproved', '-1'),
    change('provider', 'wecom'),
    change('constructor', 'false'),
    change('webhook', 'test'),
    { ...draft, changes: [] },
    { ...draft, changes: [null] },
    { ...draft, changes: [{ key: 'minSamples' }] },
    { ...draft, changes: draft.changes.concat(draft.changes) },
    { ...draft, target: 'guide' },
    { ...draft, extra: true },
    { ...draft, summary: 'https://workspace.example' },
    { ...draft, summary: ' '.repeat(3) },
  ]) {
    assert.equal(copilotSchema.safeParse(proposal).success, false)
    await a.propose(handle, proposal, true)
  }
  for (const summary of [handle, pair(), code, 'secret=private-data', 'sk-sp-x.private-data.fixture']) {
    const error = await a.propose(handle, { ...draft, summary }, true)
    assert.ok(!error.includes(summary))
  }
  assert.equal(seen.length, 1)
  for (const [target, fields] of [
    ['release', { maxOpenCases: 'null', requireApproval: 'true' }],
    ['policy', { approval: 'write', minConfidence: '0.85' }],
    ['delivery', { provider: 'feishu', reminderMinutes: '60', reminder: 'true' }],
    ['quality', { sampleRate: '2.5', confidence: '99.5', minPassRate: '99.99' }],
    ['guide', {}],
  ] as const) {
    const proposal = {
      target,
      changes: Object.entries(fields).map(([key, value]) => ({ key, value })),
      summary: '请复核。',
    }
    assert.deepEqual(copilotSchema.parse(proposal), proposal)
    const key = target === 'release' ? handle : (await a.read(pair())).handle
    assert.deepEqual(await a.propose(key, proposal), { ok: true })
  }
  assert.equal(seen.length, 10)
})

test('真实工作台接收一次性建议，插件不直接改策略或触发模型调用', async (t) => {
  const { admin } = await environment(t)
  const server = await admin.download('/api/health')
  const base = new URL(server.url).origin + bridgePath
  await server.text()
  const snapshot = await admin.call('/state')
  const { id, code } = await admin.call('/copilot/pair', input)
  const plugin = await pluginClient(t)
  const pairing = encode({ base, code })
  const { handle, ...context } = await plugin.read(pairing)
  assert.deepEqual(context, input)
  assert.deepEqual(await plugin.propose(handle, draft), { ok: true })
  const ready = await admin.call('/copilot/status', { id })
  assert.equal(ready.status, 'ready')
  assert.deepEqual(ready.proposal, draft)
  assert.deepEqual(ready.usage.estimated, ['input', 'output', 'total'])
  assert.ok(ready.usage.input > 0 && ready.usage.output > 0)
  assert.equal(ready.usage.total, ready.usage.input + ready.usage.output)
  await plugin.read(pairing, true)
  const after = await admin.call('/state')
  for (const key of ['policy', 'release', 'versions', 'modelUsage'])
    assert.deepEqual(after[key], snapshot[key])
})

// Hand a fake credential to a real foreground terminal only after Bash has
// disabled echo. The fixture records argv and environment of a fake Claude.
const terminal = String.raw`
import os, pty, sys, select, termios
key = sys.stdin.buffer.read()
pid,fd = pty.fork()
if not pid:
    os.execv('/bin/bash', ['/bin/bash', '-x', *sys.argv[1:]])
data = b''
while True:
    if not select.select([fd],[],[],5)[0]:
        os.kill(pid,9)
        raise SystemExit(99)
    try:
        chunk = os.read(fd,4096)
    except OSError:
        break
    if not chunk:
        break
    data += chunk
    if key and data.endswith(b'> '):
        if termios.tcgetattr(fd)[3] & termios.ECHO:
            os.kill(pid,9)
            raise SystemExit(98)
        os.write(fd,key+b'\n')
        key=b''
status=os.waitpid(pid,0)[1]
sys.stdout.buffer.write(data)
sys.exit(os.waitstatus_to_exitcode(status))
`
test(
  '前台入口隔离 Claude 环境，假终端隐藏录入与重设，拒绝附加命令、后台、弱权限和链接',
  {
    skip: process.platform === 'win32' || !existsSync('/usr/bin/python3'),
  },
  (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'sc-plugin test-')))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const global = join(home, '.claude')
    mkdirSync(global)
    const user = join(global, 'settings.json')
    writeFileSync(user, '{"untouched":true}', { mode: 0o600 })
    const log = join(home, 'fake.json')
    const fake = join(home, 'claude')
    writeFileSync(
      fake,
      `#!/usr/bin/env node
require('node:fs').writeFileSync(process.env.HOME+'/fake.json',JSON.stringify({args:process.argv.slice(2),env:process.env,cwd:process.cwd()}))
`,
      { mode: 0o700 },
    )
    const profile = join(home, '.config', 'servicecat-claude')
    const settings = join(profile, 'settings.json')
    const env = {
      HOME: home,
      PATH: [home, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      CLAUDE_CONFIG_DIR: global,
      ANTHROPIC_BASE_URL: 'https://outside.invalid',
      ANTHROPIC_API_KEY: 'legacy-fixture',
      ANTHROPIC_AUTH_TOKEN: 'legacy-fixture',
      CLAUDE_CODE_OAUTH_TOKEN: 'legacy-fixture',
      SERVICECAT_TRUSTED_ORIGIN: 'https://work.example',
    }
    const first = 'sk-sp-test.fixture_A.123456789'
    const next = 'sk-sp-test_fixture_B123456789'
    const file = fileURLToPath(new URL('start.sh', plugin))
    const run = (args: string[], key = '', status = 0) => {
      const child = spawnSync('/usr/bin/python3', ['-c', terminal, file, ...args], {
        env,
        input: key,
        encoding: 'utf8',
        timeout: 12000,
      })
      assert.equal(child.status, status)
      const transcript = child.stdout + child.stderr
      assert.ok(![first, next, 'legacy-fixture'].some((value) => transcript.includes(value)))
      if (key) assert.ok(!transcript.includes(key))
      assert.equal(readFileSync(user, 'utf8'), '{"untouched":true}')
    }
    assert.equal(spawnSync('/bin/bash', [file], { env, input: 'no-tty' }).status, 2)
    run(['--print', 'do not run'], '', 2)
    run(['--reset', 'extra'], '', 2)
    run([], 'invalid-credential', 1)
    assert.ok(!existsSync(settings) && !existsSync(log))
    run([], first)
    assert.equal(statSync(profile).mode & 0o777, 0o700)
    assert.equal(statSync(settings).mode & 0o777, 0o600)
    const config = () => JSON.parse(readFileSync(settings, 'utf8')).env
    assert.equal(config().ANTHROPIC_AUTH_TOKEN, first)
    assert.equal(
      config().ANTHROPIC_BASE_URL,
      'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
    )
    assert.equal(config().ANTHROPIC_MODEL, 'auto')
    const raw = readFileSync(log, 'utf8')
    assert.ok(!raw.includes(first) && !raw.includes('legacy-fixture'))
    const cli = JSON.parse(raw)
    assert.deepEqual(cli.args, [
      '--setting-sources',
      'user',
      '--tools',
      'Skill,ToolSearch',
      '--plugin-dir',
      realpathSync(fileURLToPath(plugin)),
    ])
    assert.equal(cli.env.CLAUDE_CONFIG_DIR, profile)
    assert.equal(cli.env.SERVICECAT_TRUSTED_ORIGIN, env.SERVICECAT_TRUSTED_ORIGIN)
    assert.equal(cli.cwd, join(profile, 'workspace'))
    run([])
    assert.equal(config().ANTHROPIC_AUTH_TOKEN, first)
    run(['--reset'], 'invalid-replacement', 1)
    assert.equal(config().ANTHROPIC_AUTH_TOKEN, first)
    run(['--reset'], next)
    assert.equal(config().ANTHROPIC_AUTH_TOKEN, next)
    assert.ok(!readFileSync(log, 'utf8').includes(next))
    rmSync(log)
    chmodSync(settings, 0o644)
    run([], '', 1)
    rmSync(settings)
    symlinkSync(user, settings)
    run(['--reset'], '', 1)
    assert.ok(!existsSync(log))
  },
)

test('远程模式同时要求独立批准精确来源和证书验证，禁止重定向转交配对码', async (t) => {
  if (spawnSync('openssl', ['version']).status !== 0) return t.skip('OpenSSL 不可用')
  const dir = mkdtempSync(join(tmpdir(), 'servicecat-plugin-tls-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cnf = join(dir, 'fixture.cnf')
  const key = join(dir, 'fixture.key')
  const cert = join(dir, 'fixture.crt')
  writeFileSync(
    cnf,
    '[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=IP:127.0.0.1\n',
  )
  const generated = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      cnf,
      '-subj',
      '/CN=localhost',
      '-out',
      cert,
      '-keyout',
      key,
    ],
    { env: {} },
  )
  assert.equal(generated.status, 0)
  let redirect = false
  const paths: string[] = []
  const server = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    paths.push(req.url!)
    if (redirect && req.url === bridgePath) res.writeHead(307, { Location: '/redirect' })
    res.end(JSON.stringify(input))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const origin = 'https://127.0.0.1:' + addr.port
  const pairing = encode({ base: origin + bridgePath, code: randomBytes(32).toString('base64url') })
  await (await pluginClient(t, undefined, cert)).read(pairing, true)
  await (await pluginClient(t, 'https://127.0.0.1', cert)).read(pairing, true)
  await (await pluginClient(t, origin)).read(pairing, true)
  assert.equal(paths.length, 0)
  const client = await pluginClient(t, origin, cert)
  assert.equal((await client.read(pairing)).prompt, input.prompt)
  redirect = true
  await client.read(pairing, true)
  assert.deepEqual(paths, [bridgePath, bridgePath])
})
