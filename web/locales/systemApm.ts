export default {
  '系统 APM': 'System APM',
  '查看工作区最近 3,000 条事件中的模型调用。外部系统数据需单独接入。':
    'Inspect model calls in the latest 3,000 workspace events. External data must be connected separately.',
  工作区模型调用: 'Workspace model calls',
  已超出事件窗口: 'Outside the event window',
  筛选调用来源: 'Filter by call source',
  筛选调用结果: 'Filter by call outcome',
  调用失败: 'Call failed',
  全部结果: 'All outcomes',
  重置筛选: 'Reset filters',
  '仅统计已记录的服务调用，排除本地规则与沙盒模拟。非会话来源可能仅记录成功结果。':
    'Only recorded service calls are included. Local rules and sandbox simulations are excluded. Outside conversations, only successful calls may be logged.',
  '另有个人配对回执，无法核实上游调用次数，未计入。':
    'Personal pairing receipts are excluded because upstream call counts are unknown.',
  没有符合条件的调用: 'No matching calls',
  近期事件未采集到模型调用: 'No model calls captured in recent events',
  '请调整模型、来源或结果筛选。': 'Change the model, source or outcome filter.',
  '通过已启用的模型完成一次会话或话术预览。外部调用可在分层评测中导入。':
    'Use an enabled model in a conversation or script preview. Import external calls in layered evaluations.',
  调用次数: 'Calls',
  成功率: 'Success rate',
  有数值: 'Measured',
  调用延迟: 'Call latency',
  '成功率仅按成功和失败计算。延迟分位仅使用有计时的事件。Token 仅汇总成功调用，— 为未记录，≈ 为估算，≥ 为不完整合计。':
    'Success rate uses successes and failures only. Percentiles use recorded timings. Tokens cover successful calls only. — means missing, ≈ estimated and ≥ a partial sum.',
  '查看会话 APM': 'Open session APM',
  事件标识: 'Event IDs',
} satisfies Record<string, string>
