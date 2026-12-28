# 批量指代规划：契约与性能复测

[意图流程验收](intent-flow-harness.md) · [订单变更回执](intent-effects.md) · [测量记录](benchmarks/intent-batch.json) · [基准脚本](../scripts/bench-intent-batch.ts) · [规划层回归](../tests/intent-batch-plan.test.ts)

本页记录“那两笔 / 剩下的 / 其余”这类共享批量指代在规划层的契约行为与本机耗时。基准不再只测孤立 helper：每一轮计时都走真实规划路径
`planTurn → parseBatchReference → resolveBatchOrders → 逐笔 planTurn`，并在每轮结束后核对展开证据。

## 覆盖的场景

| 场景                  | 输入                               | 期望                     | 目标笔数 |
| --------------------- | ---------------------------------- | ------------------------ | -------: |
| 计数·退款             | 那两笔都退款                       | 展开为逐笔退款计划       |        2 |
| 计数·取消             | 那三笔都取消                       | 展开为逐笔取消计划       |        3 |
| 剩余·取消             | 剩下的都取消                       | 展开为全部近期订单       |        4 |
| 歧义操作              | 那两笔退款和取消订单都办了         | 停在澄清，零工具调用     |        0 |
| 在途竞争              | 那两笔都退款（首笔已有待审批申请） | 拦下，零新调用           |        0 |
| 历史规模 5 / 50 / 200 | 那两笔都取消                       | 仅展开末尾两笔，历史另计 |        2 |

## 正确性哨兵

基准和 `tests/intent-batch-plan.test.ts` 对每轮计划同时核对：

- 展开计划均为 `matched` 状态，每笔目标恰好一条已审批写调用，目标订单互不重复；
- `batchExpansion` 的 `sourceText`、`sourceMessageId`、`operation`、`orderId`、`resolvedClause` 与原话和合成子句一致；`resolvedClause` 等于 `batchOrderInput(operation, orderId)`；
- 澄清/竞争路径只产出一条 `missing` 计划，`calls` 为空，不挂模型或转接步骤；
- 规划过程不写入任务台账（`state.tasks`）和订单簿（`state.orders`）。

歧义指代（退款与取消混在同一句）和在途竞争不会静默生成同单或跨业务竞争写；后者要求先逐笔确认保留或撤回。

## 本机实测

环境：Apple M2 Pro，macOS 26.3，arm64，Node v22.23.2。每组预热 5 轮，正式测量 30 轮，每轮使用全新种子状态和一条合成会话；耗时只计 `planTurn` 本身，不含落盘、网络、工具执行和模型调用。下列数值为三轮独立运行的最近秩中位数，单位毫秒每轮。

| 场景                         |  P50 |  P95 | 展开计划数 |
| ---------------------------- | ---: | ---: | ---------: |
| counted-refund（2 笔退款）   | 0.06 | 0.20 |          2 |
| counted-cancel（3 笔取消）   | 0.12 | 0.19 |          3 |
| remaining-cancel（4 笔取消） | 0.14 | 0.25 |          4 |
| ambiguous-operation（歧义）  | 0.03 | 0.12 |          0 |
| in-flight-contention（在途） | 0.03 | 0.04 |          0 |
| history-scale-5              | 0.07 | 0.08 |          2 |
| history-scale-50             | 0.08 | 0.21 |          2 |
| history-scale-200            | 0.13 | 0.22 |          2 |

历史规模从 5 条增长到 200 条时，P50 由 0.07 ms 升到 0.13 ms，约为 1.9 倍；未观察到平方级退化。展开成本随目标笔数线性增加，歧义与竞争路径在解析阶段即返回，成本最低。

## 复跑

```sh
node --import tsx scripts/bench-intent-batch.ts
node --import tsx --test tests/intent-batch-plan.test.ts
npm run typecheck
```

基准原始逐轮数值见 [benchmarks/intent-batch.json](benchmarks/intent-batch.json)。早期版本的 `bench-intent-batch.ts` 测的是沙盒回放与长前文插问，对应 A/B/C 对照记录保留在 `intent-order-safety.md`、`intent-replay-load.md`，属历史快照，不再代表当前脚本口径。
