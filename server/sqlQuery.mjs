import { DatabaseSync } from 'node:sqlite'
import { lstatSync } from 'node:fs'
import { dirname } from 'node:path'

let input = ''
process.stdin.setEncoding('utf8')
for await (const text of process.stdin) input += text
const { file, sql, bindings } = JSON.parse(input)
// Reject symlinked files and directories, including when the mount changes after discovery.
if (!lstatSync(dirname(file)).isDirectory() || !lstatSync(file).isFile()) throw Error('Unavailable source')
const db = new DatabaseSync(file, {
  readOnly: true,
  allowExtension: false,
  enableDoubleQuotedStringLiterals: false,
})
try {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY')
  const statement = db.prepare(sql)
  statement.setAllowBareNamedParameters(false)
  const rows = []
  let size = 0
  for (const row of statement.iterate(bindings)) {
    if (Object.values(row).some((v) => v instanceof Uint8Array)) throw Error('Unsupported binary column')
    size += Buffer.byteLength(JSON.stringify(row)) + 1
    if (size > 245760) throw Error('Oversized response')
    rows.push(row)
  }
  const message = rows.length ? rows[0].message : '未查询到匹配记录。'
  process.stdout.write(JSON.stringify({ rows, message: typeof message === 'string' ? message : undefined }))
} finally {
  db.close()
}
