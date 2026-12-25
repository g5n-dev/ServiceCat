import { createServer } from 'node:http'
import { simRegistry } from '../server/simRegistry.ts'

const file = process.env.SERVICECAT_SIM_REGISTRY_FILE
if (!file || file === ':memory:') throw Error('请设置独立的 SERVICECAT_SIM_REGISTRY_FILE 路径')
const registry = simRegistry(file, process.env.SERVICECAT_SIM_REGISTRY_KEY || '')
const port = Number(process.env.PORT ?? 4328)
const server = createServer(registry.app)
server.listen(port, '127.0.0.1', () => console.log('SIM 租约协调服务 · 本地端口', port))
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close(() => registry.close()))
