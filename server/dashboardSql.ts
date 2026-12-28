import { sqlConnection } from './sqlConnection.ts'
import type { LayoutStore } from './dashboard.ts'

type Database = {
  forTenant(tenant: string): LayoutStore
  close(): Promise<void>
}
type Values = (string | number)[]
type Row = { version: string | number; body: string }
type Driver = {
  read(sql: string, values: Values): Promise<Row | undefined>
  write(sql: string, values?: Values): Promise<boolean>
  close(): Promise<void>
}

async function connect({ options, postgres }: ReturnType<typeof sqlConnection>): Promise<Driver> {
  if (postgres) {
    const { Pool } = await import('pg')
    const pool = new Pool({
      ...options,
      max: 6,
      connectionTimeoutMillis: 3000,
      statement_timeout: 5000,
      query_timeout: 6000,
    })
    pool.on('error', () => console.warn('个人看板数据库的空闲连接已断开'))
    return {
      read: async (sql, params) => (await pool.query<Row>(sql, params)).rows[0],
      write: async (sql, params) => (await pool.query(sql, params)).rowCount === 1,
      close: () => pool.end(),
    }
  }
  const { createPool } = await import('mysql2/promise')
  const pool = createPool({
    ...options,
    connectionLimit: 6,
    queueLimit: 32,
    connectTimeout: 3000,
    supportBigNumbers: true,
    bigNumberStrings: true,
  })
  return {
    read: async (sql, params) => {
      const [rows] = await pool.execute({ sql, timeout: 5000 }, params)
      return (rows as Row[])[0]
    },
    write: async (sql, params) => {
      const [result] = await pool.execute({ sql, timeout: 5000 }, params)
      return 'affectedRows' in result && result.affectedRows === 1
    },
    close: () => pool.end(),
  }
}

// One bounded pool for the process. Tenant identity comes from the workspace
// registry. Neither the driver nor its connection options come from a browser.
export async function openLayoutDatabase(value: string): Promise<Database> {
  const connection = sqlConnection(value)
  const pg = connection.postgres
  const db = await connect(connection).catch(() => {
    throw Error('个人看板数据库驱动加载失败')
  })
  const key = pg ? 'VARCHAR(128)' : 'VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin'
  try {
    await db.write(`CREATE TABLE IF NOT EXISTS servicecat_dashboard (
      tenant_id ${key} NOT NULL, account_id ${key} NOT NULL, account_role ${key} NOT NULL,
      version BIGINT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY (tenant_id, account_id, account_role)
    )`)
  } catch {
    await db.close().catch(() => {})
    throw Error('个人看板数据库初始化失败，请检查连接、表结构和权限')
  }
  const where = pg
    ? 'tenant_id=$1 AND account_id=$2 AND account_role=$3'
    : 'tenant_id=? AND account_id=? AND account_role=?'
  return {
    close: db.close,
    forTenant: (tenant) => ({
      async read(user, role) {
        const row = await db.read('SELECT version,body FROM servicecat_dashboard WHERE ' + where, [
          tenant,
          user,
          role,
        ])
        if (!row) return
        const version = Number(row.version)
        if (!Number.isSafeInteger(version) || version < 1) throw Error('个人看板版本异常')
        return { version, body: row.body }
      },
      async write(user, role, version, body) {
        const identity = [tenant, user, role]
        if (version)
          return db.write(
            'UPDATE servicecat_dashboard SET version=version+1, body=' +
              (pg ? '$4' : '?') +
              ' WHERE ' +
              where +
              ' AND version=' +
              (pg ? '$5' : '?'),
            pg ? [...identity, body, version] : [body, ...identity, version],
          )
        // A uniqueness conflict is the only accepted first-write race. Never
        // use INSERT IGNORE, which masks unrelated data and connection errors.
        try {
          return await db.write(
            'INSERT INTO servicecat_dashboard (tenant_id,account_id,account_role,version,body) VALUES ' +
              (pg
                ? '($1,$2,$3,1,$4) ON CONFLICT (tenant_id,account_id,account_role) DO NOTHING'
                : '(?,?,?,1,?)'),
            [...identity, body],
          )
        } catch (error) {
          if (!pg && (error as { code?: string }).code === 'ER_DUP_ENTRY') return false
          throw error
        }
      },
    }),
  }
}
