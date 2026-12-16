import { request, type FullConfig } from '@playwright/test'
import { readFileSync, rmSync } from 'node:fs'
import { join, basename } from 'node:path'
export default async function setup(config: FullConfig) {
  const dir = process.env.SC_TEST_DIR!
  const client = await request.newContext({ baseURL: config.projects[0].use.baseURL })
  const r = await client.post('/api/auth/login', {
    data: { name: 'admin', password: readFileSync(join(dir, 'admin-password'), 'utf8').trim() },
  })
  if (!r.ok()) throw new Error('测试管理员登录失败')
  await client.storageState({ path: join(dir, 'login.json') })
  await client.dispose()
  return async () => {
    if (/^servicecat-e2e-[A-Za-z0-9]{6}$/.test(basename(dir))) rmSync(dir, { recursive: true, force: true })
  }
}
