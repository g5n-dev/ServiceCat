import { readdirSync, readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { posix } from 'node:path'
import type { ParserOptions } from 'prettier'
import { parsers } from 'prettier/plugins/typescript'

type Kind = 'static' | 'type' | 'lazy' | 'worker'
type Reference = { specifier: string; kind: Kind; line: number }
type Edge = Reference & { from: string; to: string }
type SyntaxNode = {
  type: string
  loc: { start: { line: number } }
  source?: SyntaxNode
  value?: string
  importKind?: string
  exportKind?: string
  specifiers?: SyntaxNode[]
  callee?: { name?: string }
  arguments?: SyntaxNode[]
}
const typeOnly = (n: SyntaxNode) => n.importKind === 'type' || n.exportKind === 'type'

// Use the installed TypeScript parser to distinguish inline types, re-exports and lazy imports.
async function references(file: string, code: string) {
  const root = await parsers.typescript.parse(code, { filepath: file } as ParserOptions)
  const refs: Reference[] = []
  function visit(node: SyntaxNode) {
    const add = (source: SyntaxNode | undefined, kind: Kind) => {
      refs.push({ specifier: source?.value ?? '<computed>', kind, line: node.loc.start.line })
    }
    if (node.type === 'TSImportType') add(node.source, 'type')
    if (node.type === 'ImportExpression') add(node.source, 'lazy')
    if (node.type === 'CallExpression' && node.callee?.name === 'require') add(node.arguments?.[0], 'static')
    if (node.type === 'NewExpression' && node.callee?.name === 'Worker') {
      const arg = node.arguments?.[0]
      add(arg?.callee?.name === 'URL' ? arg.arguments?.[0] : arg, 'worker')
    }
    if (
      node.source &&
      ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type)
    ) {
      const types = typeOnly(node) || (node.specifiers?.length && node.specifiers.every(typeOnly))
      add(node.source, types ? 'type' : 'static')
    }
    for (const [key, value] of Object.entries(node)) {
      if (!value || typeof value !== 'object' || ['loc', 'tokens', 'comments', 'range'].includes(key))
        continue
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) visit(child)
      } else if ('type' in value) visit(value as SyntaxNode)
    }
  }
  visit(root)
  return refs
}

function components(files: string[], edges: Edge[]) {
  const graph = new Map(files.map((f) => [f, new Set<string>()]))
  const reverse = new Map(files.map((f) => [f, new Set<string>()]))
  for (const { from, to } of edges) {
    graph.get(from)!.add(to)
    reverse.get(to)!.add(from)
  }
  const seen = new Set<string>()
  const order: string[] = []
  function walk(file: string, links: typeof graph, group: string[]) {
    if (seen.has(file)) return
    seen.add(file)
    for (const next of links.get(file)!) walk(next, links, group)
    group.push(file)
  }
  for (const f of files) walk(f, graph, order)
  seen.clear()
  const cycles: string[][] = []
  for (const file of order.reverse()) {
    const group: string[] = []
    walk(file, reverse, group)
    if (group.length > 1 || (group.length && graph.get(file)!.has(file))) cycles.push(group.sort())
  }
  return cycles
}

const layers = ['web', 'server', 'sdk', 'public']
function layer(file: string) {
  return file.includes('/') ? file.split('/')[0] : 'shared'
}

export function sources(root: string) {
  const files = readdirSync(root)
  for (const dir of layers) {
    for (const file of readdirSync(posix.join(root, dir), { recursive: true, encoding: 'utf8' }))
      if (dir !== 'sdk' || !/(?:^|\/)(?:dist|node_modules|build|\.venv|__pycache__)\//.test(file))
        files.push(posix.join(dir, file))
  }
  return new Map(
    files
      .filter((f) => /\.[cm]?[jt]sx?$/.test(f) && !/\.(d|config|test|spec)\.[cm]?[jt]sx?$/.test(f))
      .sort()
      .map((f) => [f, readFileSync(posix.join(root, f), 'utf8')]),
  )
}

// Limit runtime edges at domain boundaries. Contracts can still be imported as types.
const runtimeImports = new Map([
  // Reusable controls must not pull in a page, router, API client or a live workspace.
  ['web/ButtonGroup.tsx', []],
  ['web/ChartPaint.tsx', []],
  ['web/DataRing.tsx', ['react']],
  ['web/MatchText.tsx', []],
  ['web/RangeInput.tsx', ['react', 'react-dom']],
  ['web/ShareBar.tsx', []],
  // Browser selectors can run on recorded data without React or a DOM.
  ['web/overviewData.ts', ['web/waitingSince.ts']],
  ['web/waitingSince.ts', []],
  ['web/sessionMemory.ts', []],
  ['web/sessionSearch.ts', ['web/streamingDrafts.ts']],
  ['web/taskMatch.ts', []],
  ['web/workspaceDelta.ts', []],
  // Task evidence and branch comparison read the same in-memory turn data.
  ['turns.ts', []],
  ['turnSignals.ts', ['turns.ts', 'turnOrchestration.ts']],
  ['turnOrchestration.ts', []],
  ['voiceOrchestration.ts', []],
  ['planning.ts', []],
  ['plannerSearch.ts', ['planning.ts']],
  [
    'server/plannerGoals.ts',
    ['planning.ts', 'server/intent.ts', 'server/readFeedback.ts', 'server/turnSafety.ts'],
  ],
  ['server/plannerModel.ts', ['models.ts', 'planning.ts', 'server/turnSafety.ts']],
  [
    'server/planner.ts',
    [
      'node:util',
      'plannerSearch.ts',
      'planning.ts',
      'server/intent.ts',
      'server/taskReply.ts',
      'server/knowledgeQuery.ts',
      'server/turnSafety.ts',
      'server/plannerModel.ts',
      'server/plannerGoals.ts',
    ],
  ],
  ['server/voicePair.ts', ['node:util', 'voiceOrchestration.ts', 'server/modelError.ts']],
  ['server/knowledgeEndpoint.ts', ['zod', 'server/connections.ts']],
  [
    'server/knowledgeProviders.ts',
    ['node:crypto', 'node:fs', 'node:path', 'zod', 'server/knowledgeEndpoint.ts', 'server/promptSafety.ts'],
  ],
  [
    'server/knowledgeExternal.ts',
    [
      'node:fs',
      'node:path',
      'zod',
      'server/knowledgeProviders.ts',
      'server/knowledgeEndpoint.ts',
      'server/knowledgeQuery.ts',
      'server/turnSafety.ts',
    ],
  ],
  ['server/knowledgeEvidence.ts', ['server/turnSafety.ts']],
  [
    'server/customerContext.ts',
    ['server/knowledgeQuery.ts', 'server/knowledgeEvidence.ts', 'server/knowledgeEntities.ts'],
  ],
  ['server/knowledgeEntities.ts', []],
  ['server/knowledgeGraph.ts', ['server/knowledgeQuery.ts', 'server/knowledgeEntities.ts']],
  ['server/knowledgeRecall.ts', ['server/knowledgeQuery.ts', 'server/knowledgeIndex.ts']],
  ['sessionComparison.ts', ['turns.ts']],
  ['trainingTask.ts', ['turnSignals.ts']],
  ['trainingTts.ts', ['zod']],
  ['training.ts', ['zod', 'trainingTts.ts']],
  // The sampler receives a generator and store from its caller. Model usage
  // helpers must stay independent of providers, and saving labels must never sample.
  ['models.ts', []],
  ['server/trainingSampling.ts', ['node:crypto', 'zod', 'models.ts']],
  [
    'server/training.ts',
    [
      'node:crypto',
      'node:fs',
      'node:path',
      'node:sqlite',
      'node:util',
      'express',
      'zod',
      'training.ts',
      'turns.ts',
      'trainingTask.ts',
    ],
  ],
  [
    'server/knowledgeIndex.ts',
    ['server/knowledgeCopies.ts', 'server/knowledgeQuery.ts', 'server/knowledgeEmbedding.ts'],
  ],
  ['server/knowledgeEmbedding.ts', ['server/knowledgeQuery.ts', 'server/vectorIndex.ts']],
  ['server/vectorIndex.ts', []],
  ['agentPolicy.ts', []],
  ['server/answerPreference.ts', []],
  ['server/readFeedback.ts', []],
  [
    'server/agentReads.ts',
    [
      'agentPolicy.ts',
      'server/intent.ts',
      'server/turnSafety.ts',
      'server/taskReply.ts',
      'server/readFeedback.ts',
      'server/knowledgeQuery.ts',
    ],
  ],
  ['server/turnProtection.ts', ['server/turnSafety.ts', 'server/knowledgeQuery.ts']],
  ['server/turnSafety.ts', ['knowledgeNumber.ts', 'server/promptSafety.ts']],
  ['server/promptSafety.ts', []],
  ['server/modelTools.ts', ['server/modelError.ts']],
  [
    'server/knowledgeLibrary.ts',
    [
      'node:crypto',
      'node:fs',
      'node:path',
      'node:sqlite',
      'server/check.ts',
      'server/knowledgeIndex.ts',
      'server/knowledgeRevision.ts',
    ],
  ],
  ['server/knowledgeRevision.ts', ['node:crypto']],
  ['server/taskState.ts', []],
  ['server/turnContext.ts', ['server/intentOrder.ts']],
  ['server/turnVoice.ts', ['server/voiceWindow.ts']],
  ['server/voiceWindow.ts', []],
  ['server/modelRace.ts', ['server/voiceWindow.ts', 'modelRouteRules.ts', 'server/modelError.ts']],
  ['server/realtimeStream.ts', []],
  ['server/realtimeInput.ts', []],
  ['server/simResponse.ts', ['node:crypto', 'server/voiceJournal.ts']],
  ['server/voiceControl.ts', ['node:fs']],
  ['server/voiceScheduler.ts', ['server/voiceControl.ts', 'server/voiceFrames.ts']],
  ['server/voiceSignals.ts', ['server/voiceControl.ts', 'server/voiceFrames.ts']],
  ['server/voiceReceipt.ts', []],
  ['server/voiceJournal.ts', []],
  ['server/voiceObserver.ts', ['speech.ts', 'server/realtimeInput.ts', 'server/realtime.ts']],
  [
    'server/simInput.ts',
    [
      'sim.ts',
      'server/voiceSignals.ts',
      'server/voiceObserver.ts',
      'server/voiceScheduler.ts',
      'node:crypto',
      'server/simCapture.ts',
    ],
  ],
  [
    'server/simMedia.ts',
    [
      'server/simInput.ts',
      'server/simPlayback.ts',
      'server/speechDecision.ts',
      'server/simDialogue.ts',
      'server/model-transport.ts',
    ],
  ],
  ['server/turnHarness.ts', ['server/turnPrefetch.ts', 'server/turnTrace.ts']],
  ['server/turnTrace.ts', []],
  ['server/voiceRouting.ts', ['sim.ts']],
  ['server/voiceFrames.ts', []],
  ['server/voiceContext.ts', []],
  [
    'server/voiceRecognition.ts',
    ['server/voicePipeline.ts', 'server/voiceFrames.ts', 'server/model-transport.ts', 'server/intent.ts'],
  ],
  [
    'server/voicePipeline.ts',
    ['server/voiceControl.ts', 'sim.ts', 'speech.ts', 'server/voiceFrames.ts', 'server/voicePolicy.ts'],
  ],
  ['server/voicePolicy.ts', ['sim.ts', 'speech.ts', 'server/intent.ts']],
  [
    'server/voiceGuidance.ts',
    [
      'server/voicePolicy.ts',
      'server/customerContext.ts',
      'sim.ts',
      'speech.ts',
      'server/intent.ts',
      'server/knowledgeQuery.ts',
      'server/readFeedback.ts',
      'server/turnPrefetch.ts',
      'server/turnSafety.ts',
      'server/turnTrace.ts',
    ],
  ],
  ['server/realtimeGate.ts', ['speech.ts']],
  [
    'server/simArbitration.ts',
    [
      'recognition.ts',
      'speech.ts',
      'server/voiceFrames.ts',
      'server/voicePipeline.ts',
      'server/voicePolicy.ts',
      'server/voiceRouting.ts',
    ],
  ],
  [
    'server/voiceEngines.ts',
    [
      'server/simUplink.ts',
      'server/voiceReceipt.ts',
      'server/voicePipeline.ts',
      'server/realtime.ts',
      'server/simArbitration.ts',
      'server/voiceRecognition.ts',
    ],
  ],
  [
    'server/simDialogue.ts',
    [
      'server/voiceEngines.ts',
      'server/simResponse.ts',
      'server/speechDecision.ts',
      'server/voiceJournal.ts',
      'server/voiceSignals.ts',
    ],
  ],
  ['recognition.ts', []],
  ['server/recognitionDecision.ts', ['recognition.ts']],
  [
    'server/turnRecognition.ts',
    ['clarification.ts', 'server/intent.ts', 'server/recognitionDecision.ts', 'server/topic.ts'],
  ],
  ['server/intentAmbiguity.ts', ['intentTerms.ts']],
  ['clarification.ts', ['recognition.ts']],
  ['server/pcm.ts', []],
  ['server/simCapture.ts', ['speech.ts', 'server/pcm.ts']],
  ['server/simPlayback.ts', ['sdk/media-flow/index.ts', 'node:crypto']],
])
function allowedRuntimeImport(from: string, target: string) {
  if (from.startsWith('sdk/media-flow/')) return target.startsWith('sdk/media-flow/')
  return runtimeImports.get(from)?.includes(target) ?? true
}

export async function audit(files: Map<string, string>) {
  const violations: string[] = []
  const edges: Edge[] = []
  const names = [...files.keys()]
  for (const [from, code] of files) {
    const source = layer(from)
    for (const ref of await references(from, code)) {
      const spec = ref.specifier
      const report = (issue: string) =>
        violations.push(`${from}:${ref.line} [${ref.kind}] ${spec} — ${issue}`)
      if (spec === '<computed>') report('computed dependency requires review')
      if (isBuiltin(spec) && !['sdk', 'server'].includes(source))
        report('Node dependency outside server or SDK')
      if (/^(react|react-dom|lucide-react|@xyflow\/react)(\/|$)/.test(spec) && source !== 'web')
        report('UI dependency outside web')
      if (/^(express|ws)(\/|$)/.test(spec) && source !== 'server' && source !== 'sdk')
        report('server transport outside server or SDK')
      if (!spec.startsWith('.') && !spec.startsWith('/')) {
        if (ref.kind !== 'type' && !allowedRuntimeImport(from, spec)) report('unexpected runtime dependency')
        continue
      }
      if (/\.(css|svg|png|woff2|json)$/.test(spec)) continue
      const base = spec.startsWith('/') ? spec.slice(1) : posix.join(posix.dirname(from), spec)
      const to = [
        base,
        base.replace(/\.js$/, '.ts'),
        ...['.ts', '.tsx', '.mjs', '.js', '/index.ts', '/index.tsx'].map((ext) => base + ext),
      ].find((file) => files.has(file))
      if (!to) {
        report('unresolved or outside production sources')
        continue
      }
      const target = layer(to)
      const mediaPublicApi = source === 'server' && to === 'sdk/media-flow/index.ts'
      if (
        source !== target &&
        !mediaPublicApi &&
        !(target === 'shared' && (source === 'web' || source === 'server'))
      ) {
        report(`forbidden dependency ${source} → ${target}`)
      } else if (ref.kind !== 'type' && !allowedRuntimeImport(from, to)) {
        report('unexpected runtime dependency')
      }
      edges.push({ ...ref, from, to })
    }
  }
  const statics = edges.filter((e) => e.kind === 'static')
  const sizes = names
    .map((file) => {
      const code = files.get(file)!
      return { file, lines: (code.match(/\n/g)?.length ?? 0) + Number(!!code && !code.endsWith('\n')) }
    })
    .sort((a, b) => b.lines - a.lines)
  function dependents(links: Edge[]) {
    const callers = new Map<string, Set<string>>()
    for (const { from, to } of links) {
      if (!callers.has(to)) callers.set(to, new Set())
      callers.get(to)!.add(from)
    }
    return [...callers]
      .map(([file, modules]) => ({ file, count: modules.size }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8)
  }
  return {
    modules: Object.fromEntries(
      ['shared', ...layers].map((l) => [l, names.filter((f) => layer(f) === l).length]),
    ),
    references: Object.fromEntries(
      ['static', 'type', 'lazy', 'worker'].map((k) => [k, edges.filter((e) => e.kind === k).length]),
    ),
    size: {
      lines: sizes.reduce((sum, f) => sum + f.lines, 0),
      thousandLineModules: sizes.filter((f) => f.lines >= 1000),
    },
    mostImported: { static: dependents(statics), includingTypes: dependents(edges) },
    violations,
    staticCycles: components(names, statics),
    cyclesWithLazyImports: components(
      names,
      edges.filter((e) => e.kind === 'static' || e.kind === 'lazy'),
    ),
    cyclesIncludingTypesAndWorkers: components(names, edges),
  }
}
