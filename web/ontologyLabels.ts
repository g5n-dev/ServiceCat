import type { NodeType } from '../ontology'

export const ontologyLabels: Record<NodeType, string> = {
  document: '知识文档',
  category: '知识分类',
  keyword: '关键词',
  intent: '意图',
  capability: '能力',
  concept: '概念',
  product: '产品',
  process: '流程',
  policy: '制度',
  organization: '组织',
}
