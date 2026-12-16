# ServiceCat 评测数据接入

使用 Node.js 22.16 或更新版本。运行时只需要 [evidence.mjs](./evidence.mjs)，仓库内 TypeScript 项目还可以使用 [类型声明](./evidence.d.mts) 和 [字段契约](../evidence.ts)。

## 准备凭据

由目标租户的管理员在工作台生成接入密钥，把单行密钥放进仅采集程序可读的文件。示例使用 `$HOME/.config/servicecat/evidence.token`。客户端也接受由程序传入的 `token`，与 `tokenFile` 二选一。命令行只接受文件路径。

从工作台复制本租户基础地址，SDK 会追加 `/ingest`。本机默认租户示例为 `http://127.0.0.1:4318/api/evidence`，其他租户路径为 `/t/<租户标识>/api/evidence`。远程部署使用指向同一租户的 HTTPS 地址。客户端不跟随重定向。轮换密钥后，重新创建客户端或重启采集进程。

## 用探针和人工标签补齐一条记录

在项目根目录创建一个 ESM 脚本。以下两次上传共享批次 `A` 和样本标识 `demo-1`。探针记录实际观测值，后续上传只补充空缺字段。

```js
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createEvidenceClient } from './sdk/evidence.mjs'

const client = createEvidenceClient({
  baseUrl: 'http://127.0.0.1:4318/api/evidence',
  tokenFile: join(homedir(), '.config/servicecat/evidence.token'),
  run: 'A',
})
await client.probe({ sampleId: 'demo-1', traceId: 'trace-1', userEndMs: 100 })
const totals = await client.batch([
  { sampleId: 'demo-1', reference: '查询订单', expectedIntent: 'order.query' },
])
console.log(totals)
```

## 从日志追加实际发生的事件

把以下三行保存为 UTF-8 文件 `events.log`。同一样本的时间点使用同一时钟，默认单位是毫秒。

```text
INFO {"traceId":"trace-1","event":"asr.final","timestamp":160,"value":"查询订单"}
INFO {"traceId":"trace-1","event":"intent.matched","timestamp":210,"value":["order.query"]}
INFO {"traceId":"trace-1","event":"playback.started","timestamp":410}
```

```sh
node sdk/evidence.mjs \
  --base-url http://127.0.0.1:4318/api/evidence \
  --run A \
  --token-file "$HOME/.config/servicecat/evidence.token" \
  --file events.log
```

省略 `--file` 或传 `--file -` 可接收标准输入。文件默认每 1000 行发送一次，标准输入默认每行立即发送。可设置 `--batch-size 20`，读到 20 行或输入结束时发送。持续输入时应根据事件频率选择批量大小。日志每行一个 JSON 对象，允许普通文本前缀。行内 JSON 字符串里的换行应写成 `\n`。程序只在结束时输出批次计数。

用管理员或运营账号查看批次 A 的评测报告。上述样本应得到 ASR 耗时 60 ms，用户停说至实际起播 310 ms。重复上传相同三行会返回 `unchanged: 3`。写入令牌只能提交数据，读取报告需要工作台登录态。

## 字段和格式

- 每条记录提供 `sampleId`、`traceId`、`audioId` 或成对的 `sessionId` 与 `turnId`。每个标识应唯一对应同一个待评样本。跨批次比较时，沿用相同标识。
- `client.ingest(content)` 可上传单批 CSV、TSV、JSON 或 JSONL 文本。`client.ingest(rows)` 和 `client.probe(row)` 接收对象。`client.batch(rows, { batchSize, onBatch })` 支持同步或异步可迭代对象，逐批上传。`client.sidecar(stream, { batchSize })` 接受 Node 文件流、标准输入或 UTF-8 字节块。
- 自定义字段时，可在工作台保存映射，命令行用 `--profile-id`，程序用 `profileId`。也可以传入内联 `profile`，例如 `{ format: 'jsonl', unit: 's', mapping: { traceId: 'metadata.link', reply: '' }, events: { 'speaker.on': 'playStartMs' } }`。空字符串表示不映射该目标。JSON 数组包装可填写 `path: 'response.records'`。映射格式应与当前上传载体匹配。
- 一次 SDK 请求最多 1000 条记录、4 MiB，包含 JSON 封装及转义开销。批量和日志接口按行数及字节自动拆包。输入一行本身超过限制时会停止。
- 单次写入成功会返回 `added`、`updated`、`unchanged` 与 `report.run`。批量接口返回三项累计计数和 `batches`。同一条记录的非空字段发生冲突时，该请求整体失败，先前已完成的请求仍会保留。修正数据或更换批次后再提交。超时、断连和 HTTP 429 均不会自动重试，调用方可稍后使用原始标识和内容重放。

## 本机验证

```sh
./node_modules/.bin/tsx --test tests/evidence-input.test.ts tests/evidence-sdk.test.ts
```

测试自动创建临时租户和数据库，覆盖纯文本解析、凭据文件、文件和标准输入、探针与批量上报、同一标识补齐、冲突回滚、权限隔离和重启恢复。
