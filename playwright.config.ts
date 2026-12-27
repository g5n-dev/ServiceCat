import { defineConfig } from '@playwright/test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from 'node:fs'
// Only the Playwright parent allocates a directory. Do not inherit a
// caller-supplied data path and later clean up its contents.
if (!process.env.TEST_WORKER_INDEX) process.env.SC_TEST_DIR = mkdtempSync(join(tmpdir(), 'servicecat-e2e-'))
const dataDir = process.env.SC_TEST_DIR!
const port = process.env.SERVICECAT_E2E_PORT || '4527'
const baseURL = 'http://127.0.0.1:' + port
export default defineConfig({
  testDir: 'tests',
  testMatch: /.*\.spec\.ts/,
  testIgnore: 'harness-media.spec.ts',
  workers: 1,
  timeout: 35000,
  globalSetup: './tests/setup.ts',
  use: {
    baseURL,
    storageState: join(dataDir, 'login.json'),
    // This disposable browser exercises only the local app and local fixtures.
    // Do not spend the test timeout on system proxy discovery for loopback.
    launchOptions: { args: ['--no-proxy-server'] },
    channel: process.env.PW_CHANNEL || 'chrome',
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    trace:
      process.env.SERVICECAT_TRACE_ALL === '1'
        ? { mode: 'on', screenshots: false, snapshots: true, sources: false }
        : 'retain-on-failure',
  },
  webServer: {
    command: 'npm start',
    env: {
      SERVICECAT_DASHBOARD_URL: process.env.SERVICECAT_TEST_DASHBOARD_URL || '',
      SERVICECAT_DATA: dataDir,
      SERVICECAT_ADMIN_PASSWORD: '',
      SERVICECAT_DETECT: '0',
      PORT: port,
    },
    url: baseURL + '/api/health',
    reuseExistingServer: false,
  },
})
