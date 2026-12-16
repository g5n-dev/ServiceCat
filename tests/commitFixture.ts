import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, type Page } from '@playwright/test'

export async function newWorkspace(page: Page) {
  // Only the Playwright parent's throwaway directory and a never-used tenant are eligible.
  const dir = realpathSync(process.env.SC_TEST_DIR!)
  expect(dirname(dir)).toBe(realpathSync(tmpdir()))
  expect(basename(dir)).toMatch(/^servicecat-e2e-[A-Za-z0-9]{6}$/)
  const slug = 'commit-' + randomUUID().replaceAll('-', '').slice(0, 20)
  const tenant = join(dir, 'tenants', slug)
  expect(existsSync(tenant)).toBe(false)
  const prefix = '/t/' + slug
  const password = randomUUID()
  const created = await page.request.post('/api/tenants', { data: { slug, name: '写入回滚验收', password } })
  expect(created.status()).toBe(201)
  expect(await created.json()).toMatchObject({ slug, sessions: 0 })
  const login = await page.request.post(prefix + '/api/auth/login', { data: { name: 'admin', password } })
  expect(login.ok()).toBeTruthy()
  const file = join(tenant, 'studio.sqlite')
  expect(realpathSync(file)).toBe(file)

  return { file, prefix }
}
