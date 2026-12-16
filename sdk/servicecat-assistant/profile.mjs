import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, sep } from 'node:path'

const env = {
  ANTHROPIC_BASE_URL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
  ANTHROPIC_MODEL: 'auto',
  ANTHROPIC_DEFAULT_HAIKU_MODEL: 'qwen3.6-flash',
  ANTHROPIC_DEFAULT_SONNET_MODEL: 'qwen3.8-flash',
  ANTHROPIC_DEFAULT_OPUS_MODEL: 'qwen4-max',
  CLAUDE_CODE_SUBAGENT_MODEL: 'auto',
  CLAUDE_CODE_MAX_CONTEXT_TOKENS: '983616',
}
const token = /^sk-sp-[a-zA-Z0-9._-]{8,506}$/
const unsafe = '专用配置路径不安全或文件无效。请检查目录所有权、权限及符号链接。'

function folder(path, profile = false) {
  if (!existsSync(path)) mkdirSync(path, { mode: 0o700 })
  const s = lstatSync(path)
  if (!s.isDirectory() || s.uid !== process.getuid() || s.mode & (profile ? 0o077 : 0o022)) throw Error()
}

function configure() {
  const home = realpathSync(process.env.HOME)
  const root = join(home, '.config')
  const profile = join(root, 'servicecat-claude')
  const settings = join(profile, 'settings.json')
  // Do not put credentials under a checkout if HOME was pointed at a repo.
  for (let dir = profile; dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, '.git')) || existsSync(join(dir, 'sdk', 'servicecat-assistant', 'start.sh')))
      throw Error()
  }
  if (profile.startsWith(import.meta.dirname + sep)) throw Error()
  folder(root)
  folder(profile, true)
  folder(join(profile, 'workspace'), true)
  const file = lstatSync(settings, { throwIfNoEntry: false })
  if (
    file &&
    (!file.isFile() ||
      file.nlink !== 1 ||
      file.uid !== process.getuid() ||
      (file.mode & 0o777) !== 0o600 ||
      file.size > 65536)
  )
    throw Error()
  if (process.argv[2] === 'check') {
    if (!file) return console.log('missing')
    const cfg = JSON.parse(readFileSync(settings, 'utf8'))
    if (!token.test(cfg.env?.ANTHROPIC_AUTH_TOKEN) || cfg.env.ANTHROPIC_BASE_URL !== env.ANTHROPIC_BASE_URL)
      throw Error()
    return console.log('ready')
  }
  if (process.argv[2] !== 'save') throw Error()
  const key = readFileSync(0, 'utf8')
  if (!token.test(key)) {
    console.error('需要有效的个人 Token Plan 密钥。原配置未改动。')
    process.exitCode = 1
    return
  }
  const tmp = join(profile, '.settings-' + randomUUID())
  try {
    writeFileSync(tmp, JSON.stringify({ env: { ...env, ANTHROPIC_AUTH_TOKEN: key } }, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
    })
    renameSync(tmp, settings)
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp)
  }
}
try {
  configure()
} catch {
  console.error(unsafe)
  process.exitCode = 1
}
