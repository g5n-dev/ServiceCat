import { sampleInterval } from './performance.ts'
import { mountVoice } from './voice.ts'
import { resolve } from 'node:path'
import { createServer } from 'node:http'
import express from 'express'
import { createApp } from './app.ts'
import { openLayoutDatabase } from './dashboardSql.ts'

const telemetry =
  process.env.SERVICECAT_OTEL === '1' && process.env.OTEL_SDK_DISABLED !== 'true'
    ? (await import('./otel.ts')).createOtel(
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT || '',
        sampleInterval(),
        Number(process.env.OTEL_TRACES_SAMPLER_ARG ?? '0.1'),
      )
    : undefined
const url = process.env.SERVICECAT_DASHBOARD_URL
const layouts = url ? await openLayoutDatabase(url) : undefined
const service = await createApp({
  layouts: layouts?.forTenant,
  telemetry,
  dataDir: resolve(process.env.SERVICECAT_DATA || '.data'),
  demos: process.env.SERVICECAT_DEMOS !== '0',
  detect: process.env.SERVICECAT_DETECT !== '0',
  webhookKey: process.env.SERVICECAT_WEBHOOK_KEY,
})
const { app } = service
const port = Number(process.env.PORT || 4318)
const server = createServer(app)
if (process.argv.includes('--dev')) {
  const { createServer } = await import('vite')
  const vite = await createServer({
    server: {
      middlewareMode: true,
      hmr: { server },
      fs: {
        deny: ['.env*', '**/.data/**', '**/*.sqlite*', '**/master.key', '**/model-keys.json', '**/.git/**'],
      },
    },
    appType: 'spa',
  })
  app.use(vite.middlewares)
} else {
  app.use(express.static('dist'))
  app.get('/{*path}', (_req, res) => res.sendFile(resolve('dist/index.html')))
}
const stopVoice = mountVoice(server, service)
server.listen(port, '127.0.0.1', () => console.log('ServiceCat Studio  http://127.0.0.1:' + port))
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, async () => {
    stopVoice()
    server.close()
    server.closeAllConnections()
    service.close()
    await Promise.all([telemetry?.shutdown(), layouts?.close()])
    process.exit(0)
  })
