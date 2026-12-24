import { test } from 'node:test'
import assert from 'node:assert/strict'
import { audit } from '../scripts/architecture.ts'

test('架构检查区分真正的静态循环、延迟加载和类型关联', async () => {
  const result = await audit(
    new Map([
      ['web/a.ts', "import {type B} from './b'; export const load = () => import('./c')"],
      ['web/b.ts', "export * from './a'"],
      ['web/c.ts', "import './a'"],
      ['server/start.ts', "import './end.ts'; new Worker(new URL('./task.mjs', import.meta.url))"],
      ['server/end.ts', "export {start} from './start.ts'"],
      ['server/task.mjs', ''],
    ]),
  )
  assert.deepEqual(result.violations, [])
  assert.deepEqual(result.references, { static: 4, type: 1, lazy: 1, worker: 1 })
  assert.deepEqual(result.staticCycles, [['server/end.ts', 'server/start.ts']])
  assert.ok(result.cyclesWithLazyImports.some((c) => c.join() === 'web/a.ts,web/c.ts'))
  assert.ok(result.cyclesIncludingTypesAndWorkers.some((c) => c.join() === 'web/a.ts,web/b.ts,web/c.ts'))
})

test('架构检查拦截反向依赖、转导出、浏览器 Node 模块与遗漏的生产文件', async () => {
  const result = await audit(
    new Map([
      ['server/a.ts', "import '../web/b'; export type {C} from '../contracts.ts'"],
      [
        'web/b.tsx',
        "type A=import('../server/a').A; import {type B} from '../server/a'; import 'node:fs'; import('./missing')",
      ],
      [
        'contracts.ts',
        "export type {A} from './server/a'; import('./web/b'); import './tests/mock'; import 'react/jsx-runtime'; import 'express'",
      ],
      ['sdk/tool.mjs', "require('../server/a'); import('node:fs')"],
    ]),
  )
  assert.equal(result.violations.length, 11)
  assert.equal(result.violations.filter((v) => v.includes('[type]')).length, 3)
  assert.equal(result.violations.filter((v) => v.includes('unresolved')).length, 2)
  assert.deepEqual(result.staticCycles, [])
})

test('服务端只能依赖媒体 SDK 公开入口，禁止反向、浏览器和内部引用', async () => {
  const result = await audit(
    new Map([
      ['server/flow.ts', "import '../sdk/media-flow/index.ts';import '../sdk/media-flow/private.ts'"],
      ['sdk/media-flow/index.ts', "import './private.ts'"],
      ['sdk/media-flow/private.ts', "import '../../server/flow.ts'"],
      ['web/test.ts', "import '../sdk/media-flow/index.ts'"],
    ]),
  )
  assert.equal(result.violations.length, 3)
  assert.ok(
    result.violations.every((v) => !v.includes('server/flow.ts:1 [static] ../sdk/media-flow/index.ts')),
  )
})

test('轮次编排、路由记录、采集、播放和流控 SDK 不可加载网关或存储', async () => {
  const result = await audit(
    new Map([
      ['server/gateway.ts', ''],
      ['server/pcm.ts', "import 'express'"],
      ['server/turnHarness.ts', "import './turnTrace'; import './gateway'"],
      ['server/turnTrace.ts', "import 'node:sqlite'"],
      ['server/voiceRouting.ts', "import('./gateway')"],
      ['server/simCapture.ts', "import './pcm'; import './gateway'"],
      [
        'server/simPlayback.ts',
        "import type {Reply} from './gateway'; import 'node:crypto'; import('./gateway')",
      ],
      ['sdk/media-flow/index.ts', "import 'ws'; import './flow'"],
      ['sdk/media-flow/flow.ts', "import '../other'"],
      ['sdk/other.ts', ''],
    ]),
  )
  assert.equal(result.violations.length, 8)
  assert.ok(result.violations.every((v) => v.includes('unexpected runtime dependency')))
})

test('知识、轮次状态和增量流的核心模块不能绕过适配器直接加载 IO', async () => {
  const result = await audit(
    new Map([
      ['server/knowledgeIndex.ts', "import 'node:sqlite'"],
      ['server/knowledgeLibrary.ts', "import 'node:sqlite'; import 'express'"],
      ['server/knowledgeRevision.ts', "import 'node:crypto'; import 'express'"],
      ['server/taskState.ts', "import 'node:fs'"],
      ['server/turnContext.ts', "import 'node:fs'"],
      ['server/turnVoice.ts', "import 'ws'"],
      ['server/realtimeStream.ts', "import('ws')"],
      ['server/realtimeInput.ts', "import 'ws'"],
      ['server/simResponse.ts', "import 'node:crypto'; import 'node:sqlite'"],
    ]),
  )
  assert.equal(result.violations.length, 9)
  assert.ok(result.violations.every((v) => v.includes('unexpected runtime dependency')))
})
