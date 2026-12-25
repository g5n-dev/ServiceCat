# 外部知识库与重排接入

在知识库的检索说明中，运营或管理员可选择查询外部来源。普通本地检索继续使用已发布的租户和平台知识。连接外部服务不导入文档、不创建草稿，也不自动开启客户问答。

| 来源 | 能取回的内容 | 用于客户自动答复 |
| --- | --- | --- |
| 腾讯 ima | 指定知识库中匹配的标题与高亮片段 | 仅供人工核对。片段可能缺少上下文，不能列入 `live.sources`。 |
| Dify | 指定数据集中的段落，或其外部知识源返回的正文 | 需额外配置独立重排和明确的来源许可 |
| 约定格式的 HTTP 服务 | 自建知识库或网关返回的标题与正文 | 同上 |

## 1. 在工作区声明来源

找到对应租户 `tenant-knowledge.sqlite` 所在目录。在同级新建 `knowledge-providers.json`，文件仅允许运行账户读取。使用普通文件，不使用符号链接。服务启动或工作区重新打开时读取配置。更改后重启对应服务。移除文件并重启可停用该工作区的外部检索。

按使用范围删去不需要的来源。下面使用环境变量名引用密钥，示例中的库 ID 和服务地址需替换。不同工作区应分别设置环境变量与最小权限凭据，限制配置目录的写权限。浏览器无需接触凭据。

```json
{
  "providers": [
    {
      "kind": "ima",
      "name": "ima-notes",
      "knowledgeBaseId": "your-knowledge-base-id",
      "clientIdEnv": "SUPPORT_IMA_CLIENT_ID",
      "apiKeyEnv": "SUPPORT_IMA_API_KEY",
      "limit": 5,
      "timeoutMs": 1200
    },
    {
      "kind": "dify",
      "name": "dify-manual",
      "url": "https://api.dify.ai/v1",
      "datasetId": "your-dataset-id",
      "apiKeyEnv": "SUPPORT_DIFY_API_KEY"
    },
    {
      "kind": "http",
      "name": "help-center",
      "url": "https://knowledge.example.com/search",
      "apiKeyEnv": "SUPPORT_HELP_CENTER_TOKEN"
    }
  ]
}
```

- 每租户最多 4 个来源。名称在工作区内唯一，1 至 40 个字符，支持中文、字母、数字及非开头的点、下划线、连字符。名称会显示在运营界面，请勿使用机密信息。
- 单个来源的 `limit` 范围 1 至 8，默认 5。服务端只检查第一页的前 `limit` 项，空正文、重复、失效或风险候选会被丢弃。每源并发上限为 4，满载时该来源立即降级。来源并行查询，每源超时 50 至 5,000 毫秒，默认 1,200 毫秒。单次响应含解压后的内容不得超过 256 KiB。没有自动重试或分页请求。
- 只允许 HTTPS。回环调试可使用 `http://127.0.0.1`、`http://[::1]` 或 `http://localhost`。不能在地址里放凭据、查询字符串、锚点或模板，不跟随跳转。
- 配置不存在时保持本地检索。配置损坏、同名或超过 32 KiB 时整份来源配置停用。运行时缺少某个密钥、请求超时或上游返回错误时，手工检索仍保留其他成功的来源，失败列表仅返回来源名。

### 腾讯 ima

在 [ima 开放平台](https://ima.qq.com/agent-interface) 获取 Client ID 和 API Key，使用已获授权的目标知识库 ID。适配器固定调用 `POST https://ima.qq.com/openapi/wiki/v1/search_knowledge`。请求头使用 `ima-openapi-clientid` 与 `ima-openapi-apikey`，JSON 正文包含 `knowledge_base_id`、`query` 和空字符串 `cursor`。成功条件为 `code=0` 且 `data.info_list` 为数组。

只有提供 `media_id`、`title` 和 `highlight_content` 的搜索结果才能进入候选。标题命中但没有正文高亮时可能返回零条候选。不会请求文件下载地址、追踪返回的链接或把标题当成答案。ima 不提供可用于本协议的统一相关度分数，适配器保留其原始顺序。[请求及响应字段参考](https://github.com/Ttungx/ima-skill-sync/blob/c329f1ef303c1f98fec4e0c322ceb33f618f6c36/skills/ima-skill/knowledge-base/references/api.md#L271-L289) · [开源客户端对照](https://github.com/vissong/ima-cli/blob/53c6e416e626bdcfa612a404ada7447b4b4059c9/src/commands/kb.ts#L594-L631)

### Dify

提供知识库 API Key，`url` 为 API 根地址，默认 `https://api.dify.ai/v1`。适配器调用 `POST /datasets/{dataset_id}/retrieve`，通过 Bearer 头鉴权，仅发送 `query`。沿用数据集已保存的检索和重排策略。内部数据集读取 `records[].segment.content`、可选的问答 `answer` 和 `segment.document.name`。外部数据集读取 `records[].content`、`title`。如已提供数值 `score`，保留原值。参见 [Dify Service API 的 retrieveSegments](https://docs.dify.ai/en/api-reference/openapi_service.json)。

### 通用 HTTP

`url` 为搜索接口的完整固定地址。若配置 `apiKeyEnv`，使用 Bearer 头。无鉴权的本机模拟服务可省略此字段。示例请求为 `POST`，类型为 `application/json`。

```json
{"query":"音箱保修多久","limit":5}
```

返回 `hits` 数组。每项包含字符串 `title` 和 `passage`，可附带稳定的 `id` 和数值 `score`。分数沿用上游的原始尺度。各来源分数可能分别是距离、相似度或模型打分，系统不会拿这些值直接跨来源比较。

```json
{"hits":[{"id":"speaker-policy","title":"音箱保修","passage":"音箱保修一年。","score":0.91}]}
```

## 2. 先验证召回，再接入重排

运营或管理员通过已登录的工作区请求 `POST /api/knowledge/search`。

```json
{"query":"音箱保修多久","explain":true,"external":true}
```

本地候选在 `hits`，外部候选在 `external.hits`，同时可检查 `external.failed`、`external.elapsedMs` 和 `external.rerank`。命中已暂停的本地材料时，服务端会阻止外发或撤回本次在途返回的外部候选。

需要独立重排时，在同一目录新建 `knowledge-rerank.json`，指向兼容下述协议的服务。

```json
{
  "url": "https://rerank.example.com/v1/rerank",
  "model": "your-rerank-model",
  "apiKeyEnv": "SUPPORT_RERANK_TOKEN",
  "timeoutMs": 600
}
```

- 未配置重排时，先按标题、正文相关度和源内名次选出候选。独立重排启用后，会把脱敏问题、候选标题和正文发给另一个端点。请先核对数据授权。标题和正文以换行符连接，`documents` 为这些字符串组成的数组，`top_n` 等于数组长度。请求还包含 `model` 和 `query`。
- 重排响应为 `{"results":[{"index":0,"relevance_score":0.93}]}` 这样的 JSON。下标从 0 开始，每项只出现一次，候选必须全部返回，分数介于 0 和 1。示例只适用于一个候选。返回项可乱序。重排失败、编号重复、缺少候选或超时会在人工检索中回到本地排序。上游原始分为 `score`，独立重排分为 `relevance`。
- `timeoutMs` 可设 50 至 3,000 毫秒，默认 600。检索在前，重排在后。评估首声延迟时需考虑两段耗时，以及会话和任务的总超时。

## 3. 选择是否允许外部自动答复

只有对目标业务的误答代价、冲突样本和延迟做过验证后，再向重排配置添加 `live`。以下阈值仅演示字段含义，未通过特定业务或模型的线上校准。

```json
{
  "url": "https://rerank.example.com/v1/rerank",
  "model": "your-rerank-model",
  "apiKeyEnv": "SUPPORT_RERANK_TOKEN",
  "live": {"sources":["dify-manual"],"minScore":0.85,"margin":0.10}
}
```

`sources` 仅接受已配置的 Dify 或 HTTP 来源，未列名的来源不会收到客户问题。未知名称和 ima 会使自动答复配置失效。首位分数必须达到 `minScore`，有次位时首位领先幅度必须大于 `margin`。任一来源失败、重排不可用、分数不足、领先不足或命中风险内容时，保留人工复核提示。删除 `live` 并重启可退回仅供人工预览的模式。

这条路径只在获准执行的常规知识任务中使用，优先采用本地发布答案与智能体已配置的知识。不会把预取草稿、模拟对话或整个对话历史发往外部源。问题长度上限为 250 个 UTF-16 码元，超过上限或命中注入检测不会外发。系统会遮蔽常见个人信息，不能识别全部敏感内容。请勿把受限信息作为检索词。

外部答复在工作区实例内最多可复用 30 秒。到期或工作区重启后，待发送答复会重新核实，旧的外部答案不会自动重放或进入文本模型或终端实时语音模型的下一轮历史。原会话、任务记录与同轮的独立订单回执仍保留。

## 复测

```sh
node --import tsx --test --test-concurrency=1 tests/knowledge-providers.test.ts tests/knowledge-external-runtime.test.ts
```

测试使用真实本地会话、SQLite 和回环 HTTP 服务。ima 的固定域名使用模拟响应验证请求结构，未使用真实账户、付费重排服务或线上客户数据。接入实际知识库后，请先用已授权的非敏感样本验证命中、空结果、权限撤回和超时表现。
