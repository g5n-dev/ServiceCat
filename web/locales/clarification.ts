export default {
  消歧话术: 'Clarifications',
  '最低 ASR 置信度': 'Minimum ASR confidence',
  '低于阈值时请客户重说。识别服务未提供分数时跳过此项。':
    'Ask the caller to repeat below this threshold. Skip this check when no score is supplied.',
  合并等价的只读查询: 'Merge equivalent read-only queries',
  '仅当语音候选指向同一个订单或物流查询时合并，变更请求仍需确认。':
    'Merge only if all transcripts request the same order or tracking lookup. Confirm changes separately.',
  消歧原因: 'Reason for clarification',
  语音置信度过低: 'Low ASR confidence',
  语音候选不一致: 'Conflicting transcripts',
  多项业务待选择: 'Choice of requests',
  同一说法命中多项业务: 'Overlapping intent rules',
  订单号或地址不唯一: 'Multiple order IDs or addresses',
  多项变更待确认: 'Competing changes',
  追问内容: 'Follow-up message',
  还原此条默认话术: 'Reset this message',
  '按原文发送，不替换变量。': 'Sent as written, without variable substitution.',
  '适用于级联语音和文本规则。纯 Realtime 对话由语音服务商控制。':
    'Applies to cascaded voice and text rules. Your provider handles pure Realtime conversations.',
  '最低 ASR 置信度须在 0 到 1 之间。': 'Set minimum ASR confidence between 0 and 1.',
  '每条消歧话术须为 1 到 240 个字符，首尾空格不计。':
    'Each message must contain 1–240 characters, excluding surrounding spaces.',
  待修正: 'Needs attention',
  请填写追问内容: 'Enter a follow-up message',
}
