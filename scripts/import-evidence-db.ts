import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { createEvidenceClient } from '../sdk/evidence.mjs'
import { parseEvidence } from '../server/evidenceInput.ts'
import { assemble } from '../server/evidenceLink.ts'
import { sqlConnection } from '../server/sqlConnection.ts'

// This allowlist is also the database contract. No table or column names come
// from flags, the database connection string or the returned rows.
const mapping = {
  sampleId: 'sample_id',
  userText: 'user_text',
  intent: 'intent',
  expectedIntent: 'expected_intent',
  reply: 'reply',
  expectedReply: 'expected_reply',
  responseMs: 'response_ms',
  success: 'success',
}
const columns = Object.values(mapping).join(', ')
const maxBytes = 4 * 1024 * 1024
const usage =
  'npm run evidence:db -- --run <批次> [--apply --tenant <租户或 default> --token-file <文件> [--port 4318]]'
class ImportFailure extends Error {}

async function load(source: string, run: string) {
  const { postgres, options } = sqlConnection(source)
  // Fetch one extra row to reject a partial batch. Compare exact run names
  // even if the source database defaults to a case-insensitive collation.
  if (postgres) {
    const { Client } = await import('pg')
    const client = new Client({
      ...options,
      connectionTimeoutMillis: 3000,
      statement_timeout: 10000,
      query_timeout: 12000,
    })
    await client.connect()
    try {
      await client.query('BEGIN READ ONLY')
      return (
        await client.query(
          `SELECT ${columns} FROM public.servicecat_evidence WHERE run_name COLLATE "C" = $1 ORDER BY sample_id LIMIT 1001`,
          [run],
        )
      ).rows
    } finally {
      // Closing this dedicated connection rolls back the read-only transaction.
      await client.end()
    }
  }
  const { createConnection } = await import('mysql2/promise')
  const client = await createConnection({
    ...options,
    connectTimeout: 3000,
    supportBigNumbers: true,
    bigNumberStrings: true,
  })
  try {
    await client.query({ sql: 'START TRANSACTION READ ONLY', timeout: 10000 })
    const [rows] = await client.execute(
      {
        sql: `SELECT ${columns} FROM servicecat_evidence WHERE CAST(run_name AS BINARY) = CAST(? AS BINARY) ORDER BY sample_id LIMIT 1001`,
        timeout: 10000,
      },
      [run],
    )
    if (!Array.isArray(rows)) throw Error()
    return rows
  } finally {
    await client.end()
  }
}

function argumentsForImport() {
  try {
    return parseArgs({
      options: {
        run: { type: 'string' },
        apply: { type: 'boolean' },
        tenant: { type: 'string' },
        'token-file': { type: 'string' },
        port: { type: 'string' },
        help: { type: 'boolean' },
      },
    }).values
  } catch {
    throw new ImportFailure(usage)
  }
}

async function main() {
  const flags = argumentsForImport()
  if (flags.help) return console.log(usage)
  const { run, apply, tenant, 'token-file': file, port } = flags
  if (!run || run !== run.trim() || run.length > 64 || /[\x00-\x1f\x7f]/.test(run))
    throw new ImportFailure(usage)
  const source = process.env.SERVICECAT_EVIDENCE_DB_URL
  if (!source) throw new ImportFailure('请设置只读连接串 SERVICECAT_EVIDENCE_DB_URL')
  let client
  if (apply) {
    if (
      !file ||
      !tenant ||
      !/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(tenant) ||
      (port !== undefined && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535))
    )
      throw new ImportFailure(usage)
    // The SDK uses fetch. An opt-in global HTTP proxy could send a local
    // request (and the tenant credential) to a different machine.
    if (
      process.env.NODE_USE_ENV_PROXY === '1' ||
      process.execArgv.includes('--use-env-proxy') ||
      process.env.NODE_OPTIONS?.includes('--use-env-proxy')
    )
      throw new ImportFailure('写入本机服务时请关闭 Node 环境代理')
    const token = await readFile(file, 'utf8').catch(() => '')
    if (!/^ev_[\w-]{43}$/.test(token.trim())) throw new ImportFailure('请检查租户写入密钥文件')
    const prefix = tenant === 'default' ? '' : '/t/' + tenant
    client = createEvidenceClient({
      baseUrl: 'http://127.0.0.1:' + (port ?? '4318') + prefix + '/api/evidence',
      run,
      token: token.trim(),
    })
  } else if (file !== undefined || tenant !== undefined || port !== undefined) throw new ImportFailure(usage)

  const raw = await load(source, run).catch(() => {
    throw new ImportFailure('数据读取失败，请检查连接、TLS、只读权限和视图列')
  })
  if (!raw.length) throw new ImportFailure('指定批次没有数据')
  if (raw.length > 1000) throw new ImportFailure('单批最多 1000 行，请在源端拆分批次')
  // Nested JSON objects could be interpreted as additional columns by the
  // generic evidence parser. Accept flat view columns only.
  if (raw.some((row) => Object.values(row).some((v) => v !== null && typeof v === 'object')))
    throw new ImportFailure('视图仅支持文本、数字、布尔值或 NULL')
  const { rows } = parseEvidence(JSON.stringify(raw), { format: 'json', mapping })
  const batch = assemble(
    undefined,
    run,
    rows.map((data) => ({ data })),
    'sdk',
  )
  if (batch.errors.length) throw new ImportFailure('批次缺少有效观测值、样本标识或字段有冲突')
  if (
    Buffer.byteLength(JSON.stringify(batch.next)) > maxBytes ||
    Buffer.byteLength(JSON.stringify({ version: 1, run, source: 'sdk', rows })) > maxBytes
  )
    throw new ImportFailure('批次超过 4 MiB，请在源端拆分批次')
  const summary = { rows: rows.length, samples: batch.next.samples.length }
  if (!client) return console.log(JSON.stringify({ dryRun: true, ...summary }))
  const { added, updated, unchanged } = await client.ingest(rows).catch((error) => {
    const status = Number.isInteger(error?.status) ? ' HTTP ' + error.status : ''
    throw new ImportFailure('写入未确认' + status + '，请核对本机服务、租户、密钥和目标批次')
  })
  console.log(JSON.stringify({ dryRun: false, ...summary, added, updated, unchanged }))
}

// Never print database, parser or transport errors. They can contain query
// parameters, customer text, credentials and the server response.
main().catch((error) => {
  console.error(error instanceof ImportFailure ? error.message : '解析失败，请检查视图字段与数据大小')
  process.exitCode = 1
})
