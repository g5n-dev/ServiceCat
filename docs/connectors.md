# 让 ServiceCat 与其他系统互相调用

在本租户的[能力中心](http://127.0.0.1:4318/studio#capabilities)选择方向。管理员配置地址、凭据和对外服务。运营可以把已经注册的能力授权给智能体、配置意图和流程。坐席和客户没有线路管理入口。

![能力中心的 HTTP、MCP、A2A 和 OpenAI 兼容入口](screenshots/connectors.png)

## 让企业系统调用客服

1. 在「能力中心 → 对外服务」选择已启用的智能体，点「启用服务」并确认。每个租户有一个独立入口，默认关闭。当前只接受本机服务之间的请求。
2. 复制仅展示一次的访问密钥，交给调用方的凭据管理器。服务器只保存校验摘要和绑定信息。示例中的 `$SERVICECAT_KEY` 仅代表调用方提供的密钥，ServiceCat 不需要配置该环境变量。
3. 在同一窗口切换协议，复制本租户地址与请求示例。示例不包含密钥。首次调试建议在测试租户使用只读问句，正式调用会创建会话，可能触发真实业务、审批及模型计费。
4. 在「实时会话」或「业务操作」中核对结果。需要取回后续审批结果、人工接管后的答复时，按会话读取消息。切换绑定会更换密钥。关闭或更换后，旧密钥失效，新密钥也不能读取旧会话。

![未启用时可先查看服务地址、额度和调用示例](screenshots/entry-settings.png)

以界面实际显示的根地址为准。平台工作区为 `http://127.0.0.1:4318/api/entry`，企业工作区为 `http://127.0.0.1:4318/t/<企业标识>/api/entry`。以下路径均相对该地址。每次请求均需 `Authorization: Bearer <访问密钥>`，POST 使用 `application/json`。

| 场景 | 相对路径 | 请求与返回 |
| --- | --- | --- |
| 普通接口 | `POST /messages` | `{"text":"查询订单","requestId":"crm-101"}`，返回 `sessionId` 和 `reply`。下次附带 `sessionId` 续聊 |
| 后续结果 | `GET /sessions/{sessionId}/messages` | 返回状态、已完成的消息与游标。带 `?after=<上次返回的 after>` 继续，每次最多 20 条。用 `turnId` 关联原轮 |
| [MCP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) | `POST /mcp` | 无状态 Streamable HTTP，先初始化，再通过 `tools/list` 和 `tools/call` 调用 `servicecat_ask`。参数为 `text` 和可选的 `sessionId`、`requestId`，结果见 `structuredContent` |
| [A2A 1.0](https://a2a-protocol.org/latest/specification/) 与 [0.3](https://a2a-protocol.org/v0.3.0/specification/) | `GET /.well-known/agent-card.json` 和 `POST /a2a` | 支持 JSON-RPC 同步文本。分别使用 `SendMessage`、`message/send`。`messageId` 用于重试，`contextId` 续聊。旧版卡片带 `A2A-Version: 0.3` |
| [OpenAI 兼容](https://platform.openai.com/docs/api-reference/chat/create) | `GET /v1/models` 和 `POST /v1/chat/completions` | Base URL 填到 `/v1`，模型 ID 填绑定的智能体。仅接收 user、assistant 文本，以最后一条 user 消息发起本轮。沿用服务端历史，续聊传 `X-ServiceCat-Session`。不接受 system、tools 或多候选。开启流式时在生成完成后一次返回正文增量 |

**重试与隔离**　同一次请求保持密钥、会话标识、文本和请求编号不变。也可用 `Idempotency-Key` 传编号，与正文中的编号同时提供时必须相同。同一租户的四种协议共用编号空间。已有回复直接复用，处理中或编号冲突时普通接口返回 409。每次新对话或新一轮都应生成新编号。未提供编号的新请求可能再次执行。切勿把访问密钥嵌入客户浏览器、页面链接或日志。

**容量**　每租户默认最多同时执行 4 轮，初始可用 60 次，每秒恢复一次。对外入口累计限制为 1,000 个会话和 20,000 轮，换密钥不清零。普通接口超限返回 429。每个请求体最多 64 KiB，文本最多 12,000 字符。达到累计上限后需人工评估扩容和保留期限。关闭入口不删除历史，也不撤销已发出的业务操作。

## 让客服调用外部服务

| 接入方式 | 最短操作路径 |
| --- | --- |
| HTTP | 选择请求方法、URL 和 JSON 模板，也可以从 OpenAPI 文档导入。路径中的 `{{orderId}}` 会编码为路径参数。低风险 GET 可直接发起试调 |
| [SQL 查询](#sql-查询) | 挂载租户专用的 SQLite 库，选择别名，填写带命名参数的只读查询。试调时可以直接选择客户回复字段 |
| MCP | 输入服务器地址，发现工具，选择一个工具。核对输入 Schema 和必填变量模板。试调成功后保存 |
| A2A | 填根地址并以 `/` 结尾，或直接填写 Agent Card 地址。点「发现智能体」，核对名称、技能、协议版本与 RPC 地址。地址变化时重新填写令牌 |
| [OpenAI 兼容模型](http://127.0.0.1:4318/studio#models?tab=connect) | 输入 Base URL、API Key，获取模型列表或手填模型 ID。点「测试连接」后确认保存。默认保留当前对话模型，勾选「设为默认对话模型」才切换 |

HTTP、MCP、A2A 选择「测试能力」可在保存前查看真实响应和耗时。MCP、A2A、写入和需审批的调用须单独确认。试调不保存配置，但外部系统可能实际执行操作。只向可信地址发起调用，远程需要 HTTPS。管理页保存的业务令牌和模型密钥由服务端加密持久化。

![OpenAI 兼容模型的发现、测试和默认选项](screenshots/model-connect.png)

订单退款、撤单和改址需要返回本单标识及明确的办理结果。只有“ok”或“已提交”将进入待核实。接入前请核对[回执示例与人工核实流程](intent-connector-review.md)。

### 大量工具的读取方式

工作台打开 MCP 工具发现时只取当前页。点击「下一页工具」再取下一页，前一页的列表随即释放。选好的工具及其参数留在编辑草稿中。点「发现工具」重新开始。管理 API 在 `POST /mcp/discover` 中传 `paged: true` 启用同一流程。下一次附上 `pageToken`，取值为返回的 `nextPageToken`。该标识与租户、管理员、服务地址和认证关联，三分钟内有效，重新启动后失效。未指定分页的旧版调用仍支持批量发现，最多八页。

服务只在第一次需要 Schema 校验时加载校验器。按能力和 Schema 版本复用编译结果，整个进程最多缓存 64 项，且对应的 Schema 源文本合计不超过 512 KiB。达到任一上限时，优先释放最久未使用的校验器。编译后的内存用量随 Schema 复杂度变化。缓存不含调用参数、凭据或业务结果。

### SQL 查询

例如让客服用订单号查发货状态。管理员在[能力中心 → SQL 接入](http://127.0.0.1:4318/studio#capabilities?tab=sql)定义查询，运营沿用原来的能力授权、意图映射、风险审批和任务追踪。

1. 将业务方提供的**专用只读 SQLite 数据库**挂载为租户数据目录下的 `sql/sales.sqlite`。以默认设置为例，平台使用 `.data/sql/sales.sqlite`，租户 `acme` 使用 `.data/tenants/acme/sql/sales.sqlite`。服务进程要能读取该文件。别名以英文字母开头，最多 64 个英文字母、数字、下划线或连字符。不能传文件路径、远端连接串或链接文件。管理员可用 `GET /sql/sources` 查看当前租户的别名。
2. 在「SQL 接入」选择 `sales`，填写能力名称和标识。保留默认查询，点击「测试能力」，将测试参数改成真实存在的测试单号。结果里可以选择「选为回复并返回草稿」直接填写回复字段。若尚未挂载数据源，可手填别名，用沙盒检查参数和回复映射。
3. 保存并授权给测试智能体，将对应意图绑定到能力，再发“查询订单 SC20260519”。在业务操作中核对输入、任务状态和实际返回。订单号来自用户输入，**不能单独作为客户身份或数据访问授权**。敏感数据查询需由具备客户身份校验、行级授权的业务服务处理。只挂载该租户适合用于客服的最小数据集，禁止挂载平台工作库。运营可以查看任务结果。

以下为同一能力的 `POST /capabilities` 请求体。通过 `POST /capabilities/test` 试调时，把它作为 `capability`，并传入 `input: {"orderId":"SC20260519"}` 和 `confirm: false`。全部审批、较高风险和标识被判为写入的能力仍需确认。

```json
{
  "id": "sales.lookup",
  "name": "查发货状态",
  "description": "按订单号查询",
  "kind": "sql",
  "source": "sales",
  "query": "SELECT status AS message FROM orders WHERE id = :orderId LIMIT 1",
  "enabled": true,
  "risk": "low",
  "timeoutMs": 3000
}
```

查询须显式列出字段和至少一个等值条件。可用 `AS`、多个 `AND`、单列 `ORDER BY` 与 `LIMIT 1–100`。例如 `SELECT status, updated_at FROM orders WHERE id = :id AND region = :region ORDER BY updated_at DESC LIMIT 1` 可配参数模板 `{"id":"{{orderId}}","region":"shanghai"}`。模板留空按同名变量绑定。语句只接受 `:name` 命名参数，使用 SQLite 的预编译绑定，禁止模板拼接、任意语句、多表联接、表达式和通配列。复杂查询可由业务方提前提供视图或 HTTP 接口。当前只内置 SQLite 驱动。

每次正式查询在独立子进程中以只读模式执行。整个服务最多同时运行 4 个查询，超时或取消会终止进程。最多返回 100 行，行数据合计上限 240 KiB，响应上限 256 KiB，不支持二进制字段。SQL 预取只检查参数和准备查询，沙盒不会打开数据库。真实调用请先用脱敏测试数据验证。

### 将 HTTP 或 SQL 结果用作回复

在试调结果中选择一个字段，或在「回复字段」填写以点号分隔的路径，对应 API 的 `replyPath`。例如 HTTP 响应 `{"data":[{"status":"已出库"}]}` 选择 `data.0.status`，SQL 查询 `SELECT status FROM orders WHERE id = :orderId` 选择 `rows.0.status`。选字段只改草稿，不重发请求。正式执行及沙盒都会用相同规则返回 `{message, raw}`，其中 `raw` 保留原业务结果。只选适合向客户公开的文本或数字。

留空时，HTTP 保留原回复处理，SQL 默认采用第一行的 `message` 文本，空结果会提示未查询到匹配记录。指定字段缺失或无效时，试调会指出问题，任务结果带 `mappingError`，不会因映射失败重试业务操作。

### 共享连接器

管理员在工作台按 ⌘K 或 Ctrl+K 搜索「连接器」可直达管理面板。注册能力时也可以就地新增或编辑连接器，返回后继续填写该能力。切换到共享连接器会清除草稿里的独立凭据，切回独立配置时需重新输入。停用共享连接器会影响关联能力。

以库存和运价查询共用门店服务为例，管理员在「能力中心 → 管理连接器 → 新增连接器」里创建一个名为“门店”的 HTTP 连接器，基地址填 `https://shop.example.com/v1`。如果服务要求 `X-Shop-Key`，在「认证方式」选「自定义请求头」，名称填 `X-Shop-Key`，请求头值填测试凭据。请勿把凭据放到地址、函数模板或模拟结果里。

![管理三种连接器并查看每项关联的能力数量](screenshots/shared-connectors.png)

接着分别注册两个 HTTP 能力，都从「连接器」选择“门店”。库存填写相对路径 `/inventory/{{orderId}}`，运价填写 `/freight/{{orderId}}`。前者收到订单号 SC20260518 时会访问 `/v1/inventory/SC20260518`。每个函数独立配置方法、参数模板、输入 Schema、超时和风险等级。保存后分别授权并绑定意图。后续替换地址和凭据只需修改一次连接器。

| 协议 | 连接器维护 | 函数维护 |
| --- | --- | --- |
| HTTP | 固定基地址，不含查询串 | 相对路径、查询参数、GET / POST / PUT / PATCH / DELETE、参数模板 |
| MCP | 固定的 Streamable HTTP 服务地址 | 工具名、输入 Schema 和参数模板 |
| A2A | 固定的 JSON-RPC 端点 | 协议版本和消息模板。发现卡片公布其他端点时，核对后另行修改连接器 |

每个连接器可选择无需认证、Bearer 令牌、Basic 用户名和密码，或一个自定义认证请求头。自定义头不能覆盖协议头、路由头或幂等标识。现有独立配置可继续使用。绑定时原来的独立令牌会被移除，解除绑定后需要重新配置。

管理页只显示是否已保存凭据。修改协议、地址、Basic 用户名或认证头名称时需要重新输入凭据。停用会阻止新调用，已有引用会保留。先解除所有引用才能删除连接器或更换协议。已发出的请求无法通过停用撤回。连接配置变更后，原有待执行任务会重新校验，使用旧配置的评估报告需要重新运行。

[查看自定义认证请求头与关联能力的配置示例](screenshots/connector-edit.png)

### 保存后从授权走到沙盒试聊

管理员保存外部能力后，能力中心会显示接入指引。以「门店库存查询」为例，可以先用一条文字消息验证从意图识别到模拟结果的完整流程。

1. 选择接待智能体，点「能力授权」。勾选「门店库存查询」并点「保存智能体」。回到能力中心后，切换智能体可核对各自的授权状态。
2. 点「绑定意图」，核对「映射能力」已选中刚保存的能力。填写意图名称、标识和关键词，例如 `门店还有库存吗，门店存货`，启用并保存。若仅有一条已停用的映射，可点「编辑意图」重新启用。
3. 有多条启用的映射时，在「试聊意图」中选择本次要试的规则。所选意图失效时需重新选择。能力、绑定的连接器、智能体或其绑定流程停用时，请先按提示恢复配置。
4. 点「沙盒试聊」。仿真调试页会带入所选智能体，将第一条非空关键词填入输入框，并为该能力预设「模拟成功」。自动朗读已关闭，页面不会代发消息。点「交互设置」可修改模拟返回，点「完成」应用。
5. 确认显示「下一次会话 · 沙盒」，按需补上订单号等参数，再点「发送文字」。查看回复、执行状态和可能出现的审批。浏览器后退会恢复原来的智能体与试聊意图选择。

![门店库存查询已授权并绑定查询库存意图，接入指引提供沙盒试聊入口](screenshots/connector-rehearsal.png)

试聊预填内容仅用于当前标签页的这次跳转，复制地址或刷新页面不会带上这份草稿。再次发送前请核对执行方式。[注册到沙盒回执的浏览器回归](../tests/connector-onboarding.spec.ts)

### 如何选择沙盒

在「交互设置」中勾选「使用沙盒」并填写模拟结果后，点击「完成」。确认页面显示「下一次会话 · 沙盒」再输入问题。按 Esc 或关闭设置会撤销本次对接待智能体与仿真参数的更改。同一仿真模块内用侧栏或页内控件切换频道会保留已确认的模拟设置。

工作台内按 ⌘K 或 Ctrl+K 搜索「沙盒」可打开沙盒评估。打开面板本身不会运行用例。

沙盒报告超过 20 条时分页。可跨页查找输入、意图、智能体、能力标识和错误提示，也可只看失败项。长模拟回复按需展开，筛选不搜索模拟正文。整份报告的 UTF-8 JSON 上限为 8 MiB，超限后请缩短模拟值再运行。分页只减少页面渲染量，浏览器仍会接收完整报告。[验收和计时](intent-replay-load.md)

| 入口 | 适用场景 | 保存与外发范围 |
| --- | --- | --- |
| 能力中心 → 测试能力 → 使用沙盒 | 检查单个函数的变量、参数和返回结果 | 试调草稿不落库。切回真实模式后，需确认的操作要重新确认 |
| 测试评估 → 沙盒评估 | 跑全部用例，按步骤查看命中工具、模拟返回和失败原因 | 只读，不创建业务任务，不改正式回归结果或版本。内置能力只检查路由。普通「运行全部测试」仍按意图路由评估 |
| 仿真调试 → 交互设置 → 使用沙盒 | 检查真实聊天界面、任务队列、审批、失败重试、结果卡片和接管 | 模拟配置和执行记录随会话保存，结束后才能切换模式。内置订单使用会话副本。自动质检采样跳过沙盒会话 |

在「模拟能力」选一个已配置的外部函数，切换「模拟行为」。成功时输入解码后的业务 JSON，例如 `{"message":"库存 12 件","stock":12}`。MCP 和 A2A 无需填写 JSON-RPC 信封。HTTP 返回中的 `success:false`、`ok:false` 或非空 `error` 仍会被当作业务失败。选择“模拟失败”时填写错误说明，选择“模拟超时”时立即返回超时结果。可为每个函数设置不同结果，同一次运行里同一函数复用同一份数据。对话模型使用「模拟模型回复」，同一意图已有工具结果时优先使用该结果。

![选择库存函数并填写成功结果和模型回复](screenshots/sandbox-eval.png)

**沙盒不会调用业务连接器或对话模型。** 需要的模拟值缺失时会阻止调用并提示。参数模板和 Schema 仍会校验。沙盒无法验证供应商的认证、网络和协议兼容性。直接打开「测试能力」或新建普通仿真时默认使用实际调用，接入指引的「沙盒试聊」会预先选中沙盒。

**语音识别和合成仍可能访问实际服务。** 仅验证工具逻辑时使用文字输入，保持自动朗读关闭，不开启麦克风或测试语音链路。工具发现、模型连接测试、分层评测里单独发起的 AI 辅助和通知试发也各自使用实际服务。

## 从管理 API 配置

以下路径相对本租户的 `/api` 或 `/t/<企业标识>/api`。使用 `POST /auth/login` 的管理员会话 Cookie。对外访问密钥仅可调用所绑定的客服，不能代替管理会话。

- `POST /connections` 按 `id` 新建或更新连接器。例如 `{"id":"shop","name":"门店","kind":"http","url":"https://shop.example.com/v1","enabled":true,"auth":"none"}`。使用 `bearer`、`basic` 或 `header` 时另传 `secret`。Basic 还需 `username`，自定义请求头还需 `header`。仅改名称时省略密钥即可保留。清除时传 `auth:"none"` 和 `clearSecret:true`。管理员通过 `GET /state` 的 `connections` 查看元数据，`DELETE /connections/:id` 删除未引用的连接器。
- 绑定的 `capability` 带 `connectionId`。HTTP 的 `url` 填相对路径，MCP 和 A2A 填空字符串，不再传独立令牌。发现工具时同时传 `connectionId` 与连接器原始 `url`，由服务端装配认证。
- 沙盒评估使用 `POST /evaluations/run`，请求体如下面的示例。单次试调在 `POST /capabilities/test` 的请求体顶层增加同样的 `sandbox` 字段。仿真在 `POST /sessions` 创建时传 `simulation: {delayMs: 0, fail: false, sandbox: …}`。模拟配置最多 64 KiB，模型回复最多 8,000 字符。空的 `tools` 仍然启用隔离。客户入口和 Webhook 不支持这个设置。

```json
{
  "sandbox": {
    "tools": {
      "inventory": { "kind": "success", "result": { "message": "库存 12 件", "stock": 12 } },
      "freight": { "kind": "failure", "error": "暂不配送" },
      "tracking": { "kind": "timeout" }
    },
    "model": "这是测试会话中的模拟回复。"
  }
}
```

- `GET /entry-settings` 读取入口、额度与用量。`POST /entry-settings` 传 `{"action":"rotate","agentId":"mia"}` 会立即生成或更换密钥，只有当次响应带 `key`。传 `{"action":"disable"}` 关闭入口。
- `POST /mcp/discover` 或 `POST /a2a/discover` 传 `{"url":"https://example.com/"}`，凭据使用可选的 `secret`。MCP 要替换为实际工具服务地址。
- `POST /capabilities/test` 传入以下草稿。`confirm` 仅在操作者明确同意真实调用后设置。核对结果后将 `capability` 对象单独提交到 `POST /capabilities`。相同标识会更新现有能力，先核对 `GET /state`。
- `POST /models/discover`、`POST /models/test` 和 `POST /models` 依次发现、测试和保存模型。配置字段与[网关示例](../tests/gateway.test.ts)一致。建议显式传 `active: false` 以保留当前默认选项。

```json
{
  "capability": {
    "id": "partner.lookup",
    "name": "商品检索助手",
    "kind": "a2a",
    "a2aVersion": "1.0",
    "url": "https://example.com/a2a",
    "description": "按用户问题检索商品",
    "enabled": true,
    "risk": "medium",
    "timeoutMs": 10000
  },
  "input": { "text": "商品甲还有库存吗" },
  "confirm": false
}
```

模板使用实际会话提供的 `text`、`intent` 和已抽取的实体。若工具需要其他字段，需先完成参数映射。A2A 仅支持同步文本，未完成的外部任务需核实，无自动轮询、推送回调或 gRPC。OpenAI 入口仅适合支持上述消息子集的客户端。双向联调记录见[实际工作区互调](../tests/entry.test.ts)及[浏览器场景](../tests/entry-setup.spec.ts)。
