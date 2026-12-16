import type { Scene } from '../quality.ts'

export const names: Record<Scene, string> = {
  greeting: '问候语',
  waiting: '等待承接',
  fallback: '未匹配意图',
  missing: '补充信息',
  blocked: '策略拦截',
  approval: '等待审批',
  handoff: '转接人工',
  failure: '服务异常',
  stopped: '停止处理',
  corrected: '用户纠正',
}
export const scenes = Object.keys(names) as Scene[]
export const sceneTab = (scene: Scene) => 'phrase.' + scene
export const phraseScene = (tab?: string) => scenes.find((scene) => sceneTab(scene) === tab)
export const promptTab = (tab?: string) => !tab || tab === 'scripts' || !!phraseScene(tab)
