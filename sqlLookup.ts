// A deliberately small SQL dialect, shared by the editor and the server.
// Compile from identifiers instead of passing the original statement to SQLite.
export const sqlExample = 'SELECT status AS message\nFROM orders\nWHERE id = :orderId\nLIMIT 1'
export const sqlSyntax =
  '请按示例填写 SELECT 字段 FROM 表 WHERE 字段 = :参数，可用 AND、ORDER BY 和 LIMIT 1–100。'

export function lookupQuery(query = '') {
  if (!query || query.length > 4096) throw Error(sqlSyntax)
  const tokens = query.match(/[a-zA-Z_]\w*|\d+|\S/g) ?? []
  let i = 0
  function consume(word: string) {
    if (tokens[i]?.toUpperCase() !== word) return false
    i++
    return true
  }
  function expect(word: string) {
    if (!consume(word)) throw Error(sqlSyntax)
  }
  function name() {
    const token = tokens[i++]
    if (!token || !/^[A-Za-z_]\w{0,63}$/.test(token) || /^sqlite_|^pragma_|^__proto__$/i.test(token))
      throw Error(sqlSyntax)
    return token
  }
  const identifier = () => '"' + name() + '"'
  expect('SELECT')
  const fields = []
  do {
    const field = identifier()
    fields.push(consume('AS') ? field + ' AS ' + identifier() : field)
  } while (consume(','))
  expect('FROM')
  const table = identifier()
  expect('WHERE')
  const params = new Set<string>()
  const clauses = []
  do {
    const key = identifier()
    expect('=')
    expect(':')
    const param = name()
    params.add(param)
    clauses.push(key + ' = :' + param)
  } while (consume('AND'))
  let order = ''
  if (consume('ORDER')) {
    expect('BY')
    order = ' ORDER BY ' + identifier() + (consume('DESC') ? ' DESC' : consume('ASC') ? ' ASC' : '')
  }
  const limit = consume('LIMIT') ? Number(tokens[i++]) : 100
  consume(';')
  if (i !== tokens.length || !Number.isInteger(limit) || limit < 1 || limit > 100) throw Error(sqlSyntax)
  const sql =
    'SELECT ' +
    fields.join(', ') +
    ' FROM ' +
    table +
    ' WHERE ' +
    clauses.join(' AND ') +
    order +
    ' LIMIT ' +
    limit
  return { sql, params: [...params] }
}
