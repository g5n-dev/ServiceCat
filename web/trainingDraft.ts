import type {
  TrainingFormat,
  TrainingInput,
  TrainingKind,
  TrainingLabel,
  TrainingScope,
  TrainingSource,
} from '../training'
import { trainingSteps, trainingInputSchema } from '../training.ts'
import type { Turn } from '../turns'

export const kinds: Record<TrainingKind, [string, string, string, TrainingFormat]> = {
  sft: ['标准答案', 'SFT', '写出希望智能体直接给客户的答案。', 'sft'],
  pointwise: ['单条评分', 'Pointwise', '独立评价一条回复的绝对质量。', 'pointwise'],
  pairwise: ['两两偏好', 'Pairwise', '选出更好的回复，可导出为 Reward Model 或 DPO 偏好对。', 'dpo'],
  listwise: [
    '多条排序',
    'Listwise',
    '从优到劣排列。导出偏好对时，每个较优回答与其后的回答分别配对。',
    'listwise',
  ],
  dimensions: ['多维评分', 'Multi-dimensional', '分别评价每个维度，保留原始分数。', 'dimensions'],
  trajectory: [
    '多轮轨迹',
    'Trajectory',
    '从所选轮次开始，保留后续对话并评价最终效果。至少两轮，每轮都需回复。',
    'trajectory',
  ],
  ppo: [
    '单次奖励',
    'PPO-RLHF',
    '用实际采样的回复和奖励记录一次交互。可从外部填入，或调用工作台模型。',
    'ppo',
  ],
  grpo: ['组内奖励', 'GRPO', '对同一策略、同一问题的多个采样结果逐项打分，按组计算标准化奖励。', 'grpo'],
}
export const scopes: Record<TrainingScope, string> = {
  manual: '手动录入',
  live: '会话记录',
  demo: '示例会话',
  sandbox: '仿真 / 沙盒',
}
export const formats: Record<TrainingFormat, string> = {
  sft: 'SFT',
  rm: 'Reward Model',
  dpo: 'DPO',
  ppo: 'PPO-RLHF',
  grpo: 'GRPO',
  pointwise: 'Pointwise',
  listwise: 'Listwise',
  dimensions: 'Multi-dimensional',
  trajectory: 'Trajectory',
  task: '任务目标、工具与终态',
  tts: 'TTS 拟人度听评',
  raw: '原始标注（含人员与备注）',
}
export const kindKeys = Object.keys(kinds) as TrainingKind[]
export const sameSource = (a?: TrainingSource, b?: TrainingSource) =>
  !!a && !!b && a.sessionId === b.sessionId && a.messageId === b.messageId
export const sourceOf = (t: Turn) => ({ sessionId: t.session.id, messageId: t.input.id })
export function sourceScope(t: Turn): TrainingScope {
  return t.session.sandbox || t.session.simulation ? 'sandbox' : t.session.demo ? 'demo' : 'live'
}
export const answerOf = (t?: Turn) =>
  t?.responses
    .filter((m) => !m.streaming && !m.interrupted && ['assistant', 'operator'].includes(m.role))
    .map((m) => m.text.trim())
    .filter(Boolean)
    .join('\n') || ''
export function example(
  kind: TrainingKind,
  prompt: string,
  turn?: Turn,
  tr = (s: string) => s,
): TrainingLabel {
  const response = answerOf(turn)
  switch (kind) {
    case 'sft':
      return { kind, response: '' }
    case 'pointwise':
      return { kind, response, score: NaN }
    case 'pairwise':
      return { kind, a: response, b: '', choice: '' as 'a' }
    case 'listwise':
      return { kind, responses: [response, ''] }
    case 'dimensions':
      return {
        kind,
        response,
        dimensions: ['共情', '人设', '逻辑'].map((name) => ({ name: tr(name), score: NaN })),
      }
    case 'trajectory':
      return {
        kind,
        steps: turn
          ? trainingSteps(turn.session, turn.input.id)
          : [
              { role: 'user', text: prompt },
              { role: 'assistant', text: '' },
              { role: 'user', text: '' },
              { role: 'assistant', text: '' },
            ],
        score: NaN,
      }
    case 'ppo':
      return { kind, policy: '', rolloutId: '', response: '', reward: NaN }
    case 'grpo':
      return {
        kind,
        policy: '',
        rolloutId: '',
        responses: [
          { response: '', reward: NaN },
          { response: '', reward: NaN },
        ],
      }
  }
}
export function reviewError(input: TrainingInput) {
  const parsed = trainingInputSchema.safeParse(input)
  if (parsed.success) return ''
  const issue = parsed.error.issues[0]
  if (issue.path[0] === 'tts') return '请核对录音编号、合成文本、音色及五项评分'
  if (issue.path[0] === 'task') return '请核对任务目标、预期工具和预期终态'
  if (issue.code === 'custom') return issue.message
  if (issue.path[0] === 'prompt') return '请填写客户原话'
  if (issue.path.includes('choice')) return '请选择偏好判断'
  if (issue.path.includes('steps')) return '请至少提供两轮完整对话'
  if (issue.path.includes('score')) return '请为每一项选择有效分数'
  if (issue.path.includes('reward')) return '请填写所有奖励值，零分也需要明确填写'
  if (issue.path.includes('rolloutId') || issue.path.includes('policy'))
    return '请提供实际采样的策略与采样 ID'
  return '请补齐标注内容，检查长度及分值范围'
}
