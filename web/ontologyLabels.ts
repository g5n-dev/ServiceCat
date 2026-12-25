import type { NodeType, EdgeType } from '../ontology'

export const identifierLabels = { order: '订单号', product: '产品型号' }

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

export const edgeLabels: Record<EdgeType, string> = {
  belongsTo: '属于',
  hasKeyword: '关键词',
  triggeredBy: '触发词',
  invokes: '调用',
  hasChild: '子意图',
  related: '相关',
  contains: '包含',
  requires: '依赖',
  appliesTo: '适用于',
  synonym: '同义',
  references: '引用',
}
