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
      ['server/knowledgeEntities.ts', "import 'node:sqlite'"],
      ['server/customerContext.ts', "import 'express'"],
      ['server/knowledgeEvidence.ts', "import 'ws'"],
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
  assert.equal(result.violations.length, 12)
  assert.ok(result.violations.every((v) => v.includes('unexpected runtime dependency')))
})

test('任务判定与分支对比可共享轮次，采样可使用注入的接口类型和模型用量函数', async () => {
  const result = await audit(
    new Map([
      ['turns.ts', ''],
      ['turnSignals.ts', "import {turnStatus, type Turn} from './turns.ts'"],
      ['sessionComparison.ts', "import {buildTurns} from './turns'"],
      ['trainingTts.ts', "import {z} from 'zod'"],
      ['training.ts', "import {z} from 'zod'; import {ttsLabelSchema} from './trainingTts'"],
      [
        'trainingTask.ts',
        "import type {TrainingInput} from './training'; import {downlink} from './turnSignals'",
      ],
      ['models.ts', ''],
      ['server/store.ts', ''],
      [
        'server/trainingSampling.ts',
        `import {generationFields, type Generate} from '../models'
         import {type openStore} from './store'
         import type {Request} from 'express'
         import 'node:crypto'
         import 'zod'`,
      ],
      [
        'server/training.ts',
        `import 'node:sqlite'
         import 'express'
         import {trainingExport} from '../training'
         import {taskEvidence} from '../trainingTask'`,
      ],
    ]),
  )
  assert.deepEqual(result.violations, [])
  assert.deepEqual(result.staticCycles, [])
})

test('轮次、分支和训练判定不加载模型服务、存储或通信通道，TTS 标签不加载播放器', async () => {
  const forbidden = new Map([
    ['turns.ts', "import 'better-sqlite3'"],
    ['turnSignals.ts', "import 'mqtt'"],
    ['sessionComparison.ts', "import('./models')"],
    ['trainingTask.ts', "export {generationFields} from './models'"],
    ['trainingTts.ts', "import 'howler'"],
    ['training.ts', "import './models.ts'"],
    ['models.ts', "import 'openai'"],
  ])
  const { violations } = await audit(forbidden)
  assert.deepEqual(
    violations.map((v) => v.split(':')[0]),
    [...forbidden.keys()],
  )
  assert.ok(violations.every((v) => v.includes('unexpected runtime dependency')))
})

test('训练建议与标注存储分离，采样不能自行加载数据库、网关或实时连接', async () => {
  const result = await audit(
    new Map([
      ['server/gateway.ts', ''],
      ['server/store.ts', ''],
      ['server/training.ts', "import 'node:sqlite'; import './trainingSampling'"],
      [
        'server/trainingSampling.ts',
        "import './store'; import 'node:sqlite'; import('./gateway'); import 'ws'; export * from './training'",
      ],
    ]),
  )
  assert.equal(result.violations.length, 6)
  assert.ok(result.violations.every((v) => v.includes('unexpected runtime dependency')))
})

test('语音帧处理、授权与仲裁不能直接执行工具，轮次提交不加载供应商实现', async () => {
  const modules = [
    'voiceFrames',
    'voiceControl',
    'voiceScheduler',
    'voiceReceipt',
    'voiceJournal',
    'voiceSignals',
    'voiceObserver',
    'simInput',
    'simMedia',
    'vectorIndex',
    'voicePipeline',
    'voicePolicy',
    'voiceGuidance',
    'realtimeGate',
    'simArbitration',
    'voiceEngines',
    'simDialogue',
  ]
  const files = new Map([
    ['server/tasks.ts', ''],
    ['server/realtime.ts', ''],
  ])
  for (const name of modules)
    files.set('server/' + name + '.ts', name === 'simDialogue' ? "import './realtime'" : "import('./tasks')")
  const result = await audit(files)
  assert.equal(result.violations.length, modules.length)
  assert.ok(result.violations.every((v) => v.includes('unexpected runtime dependency')))
})

test('共享控件和数据计算不能反向加载工作台页面、接口或路由', async () => {
  const result = await audit(
    new Map([
      ['web/Overview.tsx', "import './DataRing'"],
      ['web/navigation.ts', ''],
      ['web/ui.tsx', ''],
      ['web/waitingSince.ts', ''],
      ['web/DataRing.tsx', "import {useId} from 'react'; import './navigation'"],
      ['web/ButtonGroup.tsx', "import type {ReactNode} from 'react'; import('./Overview')"],
      ['web/overviewData.ts', "import './waitingSince.ts'; import './ui'"],
      ['web/workspaceDelta.ts', "import 'react'"],
    ]),
  )
  assert.equal(result.violations.length, 4)
  assert.ok(result.violations.every((issue) => issue.includes('unexpected runtime dependency')))
})
