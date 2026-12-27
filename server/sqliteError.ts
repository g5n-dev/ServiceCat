// SQLite extended errors preserve the primary BUSY/LOCKED code in the low byte.
export function isSqliteBusy(error: unknown) {
  if (!(error instanceof Error) || !('errcode' in error) || typeof error.errcode !== 'number') return false
  if (!('code' in error) || error.code !== 'ERR_SQLITE_ERROR') return false
  const primary = error.errcode & 255
  return primary === 5 || primary === 6
}
