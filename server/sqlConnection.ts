// Never forward arbitrary URL options to either driver. Reject a malformed
// URL without exposing its contents (including possible credentials).
export function sqlConnection(value: string) {
  const url = URL.parse(value)
  if (
    !url ||
    !['postgres:', 'postgresql:', 'mysql:'].includes(url.protocol) ||
    !url.hostname ||
    !url.username ||
    !/^\/[^/]+$/.test(url.pathname) ||
    url.hash ||
    (url.search && url.search !== '?sslmode=verify-full') ||
    (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !url.search)
  )
    throw Error('请核对数据库连接串，远程连接需启用 sslmode=verify-full')
  const postgres = url.protocol !== 'mysql:'
  try {
    const options = {
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: Number(url.port || (postgres ? 5432 : 3306)),
      database: decodeURIComponent(url.pathname.slice(1)),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      ssl:
        url.searchParams.get('sslmode') === 'verify-full'
          ? { rejectUnauthorized: true, ...(!postgres && { verifyIdentity: true }) }
          : undefined,
    }
    if (
      !options.port ||
      [options.host, options.database, options.user, options.password].some((v) => v.includes('\0')) ||
      options.database.includes('/')
    )
      throw Error()
    return { postgres, options }
  } catch {
    throw Error('请核对数据库名称和连接参数')
  }
}
