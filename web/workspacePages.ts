import { lazy, type ComponentType } from 'react'
import type { Page } from '../shared'
import type { PageProps } from './ui'
const CardDesigner = lazy(() => import('./CardDesigner').then((x) => ({ default: x.CardDesigner })))
const Tenants = lazy(() => import('./Tenants').then((x) => ({ default: x.Tenants })))
const Knowledge = lazy(() => import('./Knowledge').then((x) => ({ default: x.Knowledge })))
const Models = lazy(() => import('./Models').then((x) => ({ default: x.Models })))
const RaceHub = lazy(() => import('./RaceHub').then((x) => ({ default: x.RaceHub })))
const Tau2Leaderboard = lazy(() => import('./Tau2Leaderboard').then((x) => ({ default: x.Tau2Leaderboard })))
const Evidence = lazy(() => import('./Evidence'))
const SessionCompare = lazy(() => import('./SessionCompare').then((x) => ({ default: x.SessionCompare })))
const Sessions = lazy(() => import('./Sessions').then((x) => ({ default: x.Sessions })))
const Voice = lazy(() => import('./Voice').then((x) => ({ default: x.Voice })))
const IntentDiscovery = lazy(() => import('./IntentDiscovery').then((x) => ({ default: x.IntentDiscovery })))
const Admin = lazy(() => import('./Admin').then((x) => ({ default: x.Admin })))
const PromptStudio = lazy(() => import('./PromptStudio').then((x) => ({ default: x.PromptStudio })))
const BadCases = lazy(() => import('./BadCases').then((x) => ({ default: x.BadCases })))
const PolicyComparison = lazy(() =>
  import('./PolicyComparison').then((x) => ({ default: x.PolicyComparison })),
)
const QualityAutomation = lazy(() =>
  import('./QualityAutomation').then((x) => ({ default: x.QualityAutomation })),
)
const Challenges = lazy(() => import('./Challenges').then((x) => ({ default: x.Challenges })))
const SimDevices = lazy(() => import('./SimDevices'))
const TrainingDesk = lazy(() => import('./TrainingDesk'))
const Frequency = lazy(() => import('./Frequency'))
const TurnMetrics = lazy(() => import('./TurnMetrics').then((x) => ({ default: x.TurnMetrics })))
const SystemObservability = lazy(() => import('./SystemObservability'))
const ABExperiment = lazy(() => import('./ABExperiment'))
const AvatarPolicy = lazy(() => import('./AvatarPolicy'))
const ReleaseProcess = lazy(() => import('./ReleaseProcess'))
const WorkspaceHistory = lazy(() => import('./WorkspaceHistory'))
const Interruptions = lazy(() => import('./Interruptions').then((x) => ({ default: x.Interruptions })))
const VoiceStudio = lazy(() => import('./VoiceStudio'))
// Load the selected page directly. Adding a page now requires an explicit
// entry, with no fallback to an entire editor or operations bundle.
const pages = {
  agents: lazy(() => import('./Agents')),
  planners: lazy(() => import('./PlannerStudio')),
  intents: lazy(() => import('./Intents')),
  policies: lazy(() => import('./Policies')),
  deployment: lazy(() => import('./Deployment')),
  flow: lazy(() => import('./FlowStudio').then((x) => ({ default: x.FlowStudio }))),
  capabilities: lazy(() => import('./Capabilities').then((x) => ({ default: x.Capabilities }))),
  executions: lazy(() => import('./Executions')),
  trace: lazy(() => import('./Trace')),
  evaluations: lazy(() => import('./Evaluations')),
  quality: PromptStudio,
  overview: lazy(() => import('./Overview')),
  insights: lazy(() => import('./Insights')),
  settings: Admin,
  billing: Admin,
  sessions: Sessions,
  models: Models,
  voice: Voice,
  simulator: Voice,
  cards: CardDesigner,
  tenants: Tenants,
  knowledge: Knowledge,
} satisfies Record<Page, ComponentType<PageProps>>

export function resolveBody(page: Page, sub?: string): ComponentType<PageProps> {
  if (page === 'agents' && sub === 'orchestration') return VoiceStudio
  if (page === 'insights' && sub === 'discovery') return IntentDiscovery
  if (page === 'insights' && sub === 'frequency') return Frequency
  if (page === 'quality') {
    switch (sub) {
      case 'training':
        return TrainingDesk
      case 'challenges':
      case 'annotations':
        return Challenges
      case 'cases':
        return BadCases
      case 'ab':
        return ABExperiment
      case 'policy':
        return PolicyComparison
      case 'automation':
        return QualityAutomation
      case 'metrics':
        return TurnMetrics
      default:
        return PromptStudio
    }
  }
  if (page === 'voice') {
    if (sub === 'devices') return SimDevices
    if (sub === 'interruptions') return Interruptions
    return Voice
  }
  if (page === 'trace' && sub === 'system') return SystemObservability
  if (page === 'evaluations' && sub === 'race') return RaceHub
  if (page === 'evaluations' && sub === 'leaderboard') return Tau2Leaderboard
  if (page === 'evaluations' && sub === 'evidence') return Evidence
  if (page === 'sessions' && sub === 'compare') return SessionCompare
  if (page === 'policies' && sub === 'avatar') return AvatarPolicy
  if (page === 'policies' && sub === 'release') return ReleaseProcess
  if (page === 'deployment' && sub === 'history') return WorkspaceHistory
  return pages[page]
}
