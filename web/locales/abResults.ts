export default {
  'A/B 分组结果': 'A/B results',
  离线实验: 'Offline experiment',
  '不分配线上流量。B 组目标占比': 'No live traffic is routed. Target share for B',
  分组单元: 'Assignment units',
  样本数: 'Samples',
  通过率: 'Pass rate',
  平均计划调用数: 'Avg. planned calls',
  'pp 表示百分点。各组按实际样本数计算，样本少时波动较大。结果仅描述差异，不能推断因果。':
    'pp means percentage points. Rates use the observed samples in each group. Small samples can vary widely. Differences are descriptive and do not imply causation.',
  筛选实验组: 'Filter by experiment group',
  只看未通过: 'Failed only',
  没有符合条件的分组样本: 'No matching samples in these groups.',
} satisfies Record<string, string>
