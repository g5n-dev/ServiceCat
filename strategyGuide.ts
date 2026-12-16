export const guideTracks = [
  'policy',
  'interruption',
  'phrases',
  'cards',
  'intents',
  'quality',
  'avatar',
] as const
export type GuideTrack = (typeof guideTracks)[number]
export const optionalSteps = ['train', 'invoke', 'observe', 'experiment'] as const
export type OptionalStep = (typeof optionalSteps)[number]
export type StrategyGuide = { version: number; hidden: Partial<Record<GuideTrack, OptionalStep[]>> }
export const defaultStrategyGuide: StrategyGuide = { version: 0, hidden: {} }
