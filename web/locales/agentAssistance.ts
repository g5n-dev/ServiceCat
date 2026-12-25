export default {
  辅助策略: 'Agent assistance',
  未开启: 'Off',
  '仅管理员可更改智能体辅助策略及其授权。':
    'Only administrators can change agent assistance and its permissions.',
  每轮只读查询上限: 'Lookup limit per turn',
  批量查单参考值: 'Batch order guide',
  '批量查单参考值 5 来自 τ² 零售查单轨迹。优先覆盖完整任务，覆盖相同时选择模型请求更少的上限。':
    'The reference limit of 5 for batch orders comes from τ² retail order traces. It maximizes full task coverage, then minimizes model requests.',
  回复偏好保留天数: 'Days to keep reply preferences',
  '规则未命中时，模型可选择已授权的内置查询。查订单和物流须提供本轮订单号。并行路由、绑定流程、主题约束和沙盒均停用此查询。':
    'When no rule matches, the model can choose approved built-in lookups. Orders and tracking require an order ID in this turn. Parallel routing, linked flows, topic limits and sandboxes disable these lookups.',
  '当前配置不满足查询条件，请核对对话模型、流程和主题。':
    'Lookups are inactive. Check your chat model, flow and topic settings.',
  '同一客户可对该智能体说「记住我喜欢简短回答」或「忘记我的偏好」。':
    'Customers can tell this agent “记住我喜欢简短回答” to remember a preference for brief replies, or “forget my preferences” to clear it.',
  从已关闭案例学习: 'Learn from closed cases',
  '仅复用不同订单中一致的查单或物流纠错结果。':
    'Reuse matching corrections from different orders for order and tracking queries only.',
  严格事实核验: 'Strict fact checks',
  '按完整语句核对模型回复中的业务事实，可能延后首次出声。':
    'Check business claims one full sentence at a time. Speech may start later.',
  覆盖指令: 'Instruction override',
  索取隐藏指令: 'Hidden instructions requested',
  伪造角色: 'Role impersonation',
  绕过权限: 'Permission bypass',
  未发现冲突: 'No conflict detected',
  缺少依据: 'Insufficient evidence',
  与依据冲突: 'Conflicts with evidence',
  缺少操作回执: 'Missing action receipt',
  含敏感信息: 'Sensitive information',
  已忘记: 'Forgotten',
  本轮已使用: 'Used this turn',
  达到上限: 'Limit reached',
  重复查询已停止: 'Duplicate lookup stopped',
  查询未获授权: 'Lookup denied',
  已拦截提示注入: 'Prompt injection blocked',
  已脱敏消息数: 'Messages redacted',
  回复偏好: 'Reply preference',
  参考纠错案例数: 'Corrections used',
  规划轮数: 'Planning rounds',
  '只读查询 / 上限': 'Lookups / limit',
  规划状态: 'Planning status',
  事实核验: 'Fact check',
  防护与决策: 'Safeguards and decisions',
}
