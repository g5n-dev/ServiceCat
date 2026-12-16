// Node.js 22.16+. Read a deliberately exported list; never contact AD, LDAP or Graph.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { parseArgs } from 'node:util'

const maxUsers = 500
const maxBytes = 4 * 1024 * 1024
const maxResponse = 128 * 1024
const userSchema = 'urn:ietf:params:scim:schemas:core:2.0:User'
const patchSchema = 'urn:ietf:params:scim:api:messages:2.0:PatchOp'
const help =
  'node sdk/directory-sync.mjs --base-url <SCIM v2> --format ldif|graph --file <导出文件> --token-file <令牌文件> [--apply]'
class SyncError extends Error {}
function check(ok, message) {
  if (!ok) throw new SyncError(message)
}

function read(path, limit, name) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    check(info.isFile() && info.size > 0 && info.size <= limit, name + '为空、类型无效或超过大小限制')
    const buffer = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, null)
      if (!n) break
      offset += n
    }
    check(offset === info.size, name + '读取中发生变化')
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset))
  } catch (error) {
    if (error instanceof SyncError) throw error
    throw new SyncError(name + '读取失败，请检查路径、权限和 UTF-8 编码')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function text(value, max) {
  check(
    typeof value === 'string' &&
      value.trim().length > 0 &&
      value.trim().length <= max &&
      value.isWellFormed() &&
      !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value),
    '账号字段缺少、超长或含非法字符',
  )
  return value.trim()
}
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i
function account(id, name, display, active) {
  const key = text(id, 128)
  check(/^[A-Za-z0-9._@:-]+$/.test(key), '目录标识格式无效')
  const userName = text(text(name, 64).normalize('NFKC'), 64)
  check(!/["\\]/.test(userName), '登录名含不支持的字符')
  return {
    externalId: uuid.test(key) ? key.toLowerCase() : key,
    userName,
    displayName: text(display, 128),
    active,
  }
}
function graph(input) {
  let result
  try {
    result = JSON.parse(input)
  } catch {
    throw new SyncError('Graph 导出文件不是合法 JSON')
  }
  // JSON.parse keeps only the last occurrence. Do not let a second
  // accountEnabled or id silently win, even when the key is escaped.
  const objects = []
  for (const [token] of input.matchAll(/[{}]|"(?:[^"\\]|\\.)*"(?:\s*:)?/gu)) {
    if (token === '{') {
      check(objects.length < 32, 'Graph 文件嵌套过深')
      objects.push(new Set())
    } else if (token === '}') objects.pop()
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1))
      const fields = objects.at(-1)
      check(!fields.has(key), 'Graph 对象含重复字段')
      fields.add(key)
    }
  }
  const rows = Array.isArray(result) ? result : result?.value
  check(Array.isArray(rows), '请提供 Graph 用户数组或含 value 数组的导出')
  check(
    !result['@odata.nextLink'] && !result['@odata.deltaLink'],
    '请先合并完整用户列表，不能使用分页或增量响应',
  )
  check(rows.length > 0 && rows.length <= maxUsers, '每次仅支持 1–500 个用户')
  return rows.map((row) => {
    check(
      row && !row['@removed'] && typeof row.accountEnabled === 'boolean',
      'Graph 用户必须含布尔 accountEnabled，不接受删除记录',
    )
    return account(row.id, row.userPrincipalName, row.displayName, row.accountEnabled)
  })
}

function decode(key, encoded, value) {
  if (!encoded) return value
  const bytes = Buffer.from(value, 'base64')
  check(value.length > 0 && bytes.toString('base64') === value, 'LDIF Base64 编码无效')
  if (key === 'objectguid' && bytes.length === 16) {
    // AD serializes the GUID's first three components little endian.
    const hex = bytes.toString('hex')
    return [
      bytes.subarray(0, 4).reverse().toString('hex'),
      bytes.subarray(4, 6).reverse().toString('hex'),
      bytes.subarray(6, 8).reverse().toString('hex'),
      hex.slice(16, 20),
      hex.slice(20),
    ].join('-')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new SyncError('LDIF 文本不是合法的 UTF-8')
  }
}
const attributes = new Set([
  'dn',
  'entryuuid',
  'objectguid',
  'userprincipalname',
  'uid',
  'samaccountname',
  'displayname',
  'cn',
  'useraccountcontrol',
  'nsaccountlock',
  'msds-useraccountdisabled',
])
function ldifAccount(row) {
  check(row.dn?.trim(), '缺少 LDIF 记录的 dn')
  const ids = [row.entryuuid, row.objectguid]
    .filter((x) => x !== undefined)
    .map((s) => s.trim().toLowerCase())
  check(
    ids.length && ids.every((id) => uuid.test(id) && id === ids[0]),
    '需要明确且一致的 entryUUID 或 objectGUID',
  )
  const disabled = new Set()
  if (row.useraccountcontrol !== undefined) {
    const value = row.useraccountcontrol.trim()
    check(
      /^\d{1,10}$/.test(value) && Number(value) <= 0xffffffff,
      'userAccountControl 必须为无符号十进制整数',
    )
    disabled.add((Number(value) & 2) !== 0)
  }
  for (const value of [row.nsaccountlock, row['msds-useraccountdisabled']]) {
    if (value === undefined) continue
    check(/^(true|false)$/i.test(value.trim()), 'LDAP 禁用标记应为 TRUE 或 FALSE')
    disabled.add(value.trim().toLowerCase() === 'true')
  }
  check(disabled.size <= 1, 'LDAP 禁用标记相互冲突')
  return account(
    ids[0],
    row.userprincipalname ?? row.uid ?? row.samaccountname,
    row.displayname ?? row.cn,
    disabled.size ? disabled.has(false) : undefined,
  )
}

function ldif(input) {
  const rows = []
  let row = Object.create(null),
    seen = false,
    version = false
  function flush() {
    if (!seen) return
    check(rows.length < maxUsers, '每次仅支持 1–500 个用户')
    rows.push(ldifAccount(row))
    row = Object.create(null)
    seen = false
  }
  // Unfold only a continuation of a non-empty physical line. Never resolve URL values.
  const lines = input
    .replace(/\r\n?/g, '\n')
    .replace(/(?<=[^\n])\n /g, '')
    .split('\n')
  for (const line of lines) {
    if (!line) {
      flush()
      continue
    }
    if (line.startsWith('#')) continue
    if (!rows.length && !seen && !version && /^version: *1$/i.test(line)) {
      version = true
      continue
    }
    const match = /^([a-zA-Z0-9.-]+)((?:;[a-zA-Z0-9-]+)*):([:<]?) *(.*)$/u.exec(line)
    check(match && match[3] !== '<', 'LDIF 记录格式不正确或包含外部引用')
    const key = match[1].toLowerCase()
    check(
      !['changetype', 'control', 'deleteoldrdn', 'newrdn', 'newsuperior', 'version'].includes(key),
      '仅支持 LDIF 用户导出，不接受变更指令',
    )
    seen = true
    if (!attributes.has(key)) continue
    check(
      !match[2] || (key === 'objectguid' && match[2].toLowerCase() === ';binary'),
      '不支持带选项的目录属性',
    )
    check(!Object.hasOwn(row, key), 'LDIF 中同一账号字段重复')
    row[key] = decode(key, match[3] === ':', match[4])
  }
  flush()
  check(rows.length, '导出中没有用户')
  return rows
}
function endpoint(value) {
  const url = URL.parse(value)
  check(
    url &&
      /^https?:\/\/[^/?#@\\\s]+(?:\/t\/[a-z][a-z0-9-]{1,30}[a-z0-9])?\/api\/scim\/v2\/?$/.test(value) &&
      !url.username &&
      !url.password &&
      (url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)),
    '请指定 HTTPS 的 ServiceCat SCIM v2 地址，仅本机回环可使用 HTTP',
  )
  return url.href.replace(/\/$/, '') + '/Users'
}

function client(base, token) {
  const deadline = AbortSignal.timeout(300000)
  async function request(method, path, body, etag) {
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(10000)])
    try {
      const response = await fetch(base + path, {
        method,
        redirect: 'error',
        signal,
        headers: {
          authorization: 'Bearer ' + token,
          accept: 'application/scim+json, application/json',
          ...(body && { 'content-type': 'application/scim+json' }),
          ...(etag && { 'if-match': etag }),
        },
        body: body ? JSON.stringify(body) : undefined,
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new SyncError('SCIM ' + method + ' HTTP ' + response.status)
      }
      if (method === 'PATCH' && response.status === 204) return null
      const chunks = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.byteLength
        check(size <= maxResponse, 'SCIM 响应超过 128 KiB')
        chunks.push(chunk)
      }
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    } catch (error) {
      if (error instanceof SyncError) throw error
      throw new SyncError(signal.aborted ? 'SCIM 请求超时' : 'SCIM 请求失败，请核对连接、重定向和响应格式')
    }
  }
  async function find(key, value) {
    const query = new URLSearchParams({ filter: key + ' eq ' + JSON.stringify(value), count: '2' })
    const list = await request('GET', '?' + query)
    check(
      Array.isArray(list?.Resources) && list.totalResults === list.Resources.length && list.totalResults <= 1,
      'SCIM 查询结果不唯一或不完整',
    )
    if (list.totalResults === 0) return null
    const found = list.Resources[0]
    check(
      typeof found?.id === 'string' &&
        /^[\w-]{1,128}$/.test(found.id) &&
        typeof found.userName === 'string' &&
        typeof found.active === 'boolean' &&
        (key === 'externalId'
          ? found.externalId === value
          : found.userName.normalize('NFKC').trim().toLowerCase() === value.toLowerCase()),
      'SCIM 查询结果与过滤条件不符',
    )
    return found
  }
  async function plan(user) {
    const existing = await find('externalId', user.externalId)
    const byName = await find('userName', user.userName)
    check(
      !byName || (existing && byName.id === existing.id && byName.externalId === existing.externalId),
      '登录名已属于另一账号，请人工核对',
    )
    const etag = existing?.meta?.version
    check(
      etag === undefined || (typeof etag === 'string' && /^(?:W\/)?"[\w.:-]{1,128}"$/.test(etag)),
      'SCIM 账号版本无效',
    )
    const target = { ...user, active: user.active ?? existing?.active ?? false }
    const changes = ['userName', 'displayName', 'active'].filter((key) => existing?.[key] !== target[key])
    check(!existing || !changes.length || etag, 'SCIM 缺少待修改账号的版本，无法安全写入')
    return {
      target,
      changes,
      existing,
      etag,
      operation: !existing ? 'create' : changes.length ? 'update' : 'unchanged',
    }
  }
  async function write({ target, changes, existing, etag }) {
    let result
    if (!existing) {
      result = await request('POST', '', { schemas: [userSchema], ...target })
    } else {
      result = await request(
        'PATCH',
        '/' + encodeURIComponent(existing.id),
        {
          schemas: [patchSchema],
          Operations: changes.map((path) => ({ op: 'replace', path, value: target[path] })),
        },
        etag,
      )
      if (!result) result = await find('externalId', target.externalId)
    }
    check(
      result?.id &&
        (!existing || existing.id === result.id) &&
        Object.keys(target).every((k) => result[k] === target[k]),
      'SCIM 返回的成员状态与计划不符，请重新预览',
    )
  }
  return { plan, write }
}

async function main() {
  let options
  try {
    const { values, tokens } = parseArgs({
      tokens: true,
      options: {
        'base-url': { type: 'string' },
        format: { type: 'string' },
        file: { type: 'string' },
        'token-file': { type: 'string' },
        apply: { type: 'boolean' },
        help: { type: 'boolean' },
      },
    })
    if (new Set(tokens.map((t) => t.name)).size !== tokens.length) throw new Error()
    options = values
  } catch {
    throw new SyncError(help)
  }
  if (options.help) {
    console.log(help)
    return
  }
  check(
    options.file &&
      options['token-file'] &&
      options['base-url'] &&
      ['ldif', 'graph'].includes(options.format),
    help,
  )
  const base = endpoint(options['base-url'])
  const input = read(options.file, maxBytes, '导出文件')
  const users = options.format === 'ldif' ? ldif(input) : graph(input)
  check(new Set(users.map((u) => u.externalId.toLowerCase())).size === users.length, '目录标识重复')
  check(new Set(users.map((u) => u.userName.toLowerCase())).size === users.length, '登录名重复')
  const token = read(options['token-file'], 4096, '令牌文件').trim()
  check(/^[A-Za-z0-9._~+/-]+=*$/.test(token), '令牌文件格式无效')
  const { plan, write } = client(base, token)
  const actions = []
  const ids = new Set()
  // Validate all names and external identities before the first write.
  for (const user of users) {
    const action = await plan(user)
    if (action.existing) {
      check(!ids.has(action.existing.id), '多个目录条目指向同一账号')
      ids.add(action.existing.id)
    }
    actions.push(action)
  }
  let applied = 0
  if (options.apply) {
    try {
      for (const action of actions) {
        if (action.operation === 'unchanged') continue
        await write(action)
        applied++
      }
    } catch (error) {
      throw new SyncError(
        (error instanceof SyncError ? error.message : '写入失败') +
          '。已确认写入 ' +
          applied +
          ' 条，请重新预览后核对',
      )
    }
  }
  console.log(
    JSON.stringify({
      mode: options.apply ? 'apply' : 'preview',
      total: users.length,
      applied,
      create: actions.filter((a) => a.operation === 'create').length,
      update: actions.filter((a) => a.operation === 'update').length,
      unchanged: actions.filter((a) => a.operation === 'unchanged').length,
      actions: actions.map(({ operation, changes, target, existing }, i) => ({
        row: i + 1,
        operation,
        changes,
        active: target.active,
        statusSource:
          users[i].active !== undefined ? 'directory' : existing ? 'preserved' : 'inactive-default',
      })),
    }),
  )
}
main().catch((error) => {
  console.error(error instanceof SyncError ? error.message : '目录同步失败，请检查输入和服务状态')
  process.exitCode = 1
})
