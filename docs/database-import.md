# 从 PostgreSQL 或 MySQL 导入分层评测

[命令行导入器](../scripts/import-evidence-db.ts) 每次从一个已授权的只读视图读取一个批次。默认只在当前进程中解析、合并和校验，无需启动工作台。加上 `--apply` 才会通过[评测 SDK](../sdk/README.md)向指定本机租户写入。命令不会创建视图、开启租户写入或自动重试。

## 1. 准备只读视图

请数据管理员按授权范围创建视图。PostgreSQL 使用 `public.servicecat_evidence`，MySQL 使用连接串所选数据库内的 `servicecat_evidence`。连接账号只需读取该视图。下例可在独立测试库中创建一条合成样本。

```sql
CREATE VIEW servicecat_evidence AS
SELECT 'release-A' AS run_name,
       'sample-001' AS sample_id,
       '查询库存' AS user_text,
       'stock.query' AS intent,
       'stock.query' AS expected_intent,
       '可以发货' AS reply,
       '可以发货' AS expected_reply,
       215 AS response_ms,
       1 AS success;
```

接入企业数据时，在视图内把已脱敏的源字段映射为下列固定列。只提供本次获准评测的数据，不要包含联系方式、账号、密钥或真实订单号。导入器不会自动清理原话或回复中的个人信息。

| 视图列 | 写入字段 | 约束 |
| --- | --- | --- |
| `run_name` | `run` | 批次名，1–64 个字符，区分大小写，无首尾空白和控制字符 |
| `sample_id` | `sampleId` | 稳定的脱敏样本标识，建议文本，最多 128 个字符 |
| `user_text` | `userText` | 客户原话 |
| `intent`、`expected_intent` | `intent`、`expectedIntent` | 实际、预期意图序列，多项用逗号分隔 |
| `reply`、`expected_reply` | `reply`、`expectedReply` | 实际、预期回复 |
| `response_ms` | `responseMs` | 非负毫秒数 |
| `success` | `success` | 布尔值或 0、1 |

九列均需存在。缺失的观测值用 SQL `NULL` 表示，保留零耗时和失败值。建议每个样本一行，至少一项观测值。只接受标量，额外列不进入查询。相同样本的非空字段有冲突时整批拒绝。字段长度和指标定义见[分层评测协议](evidence.md)。

## 2. 演练一个批次

安装项目依赖后，将连接串通过密钥管理工具注入 `SERVICECAT_EVIDENCE_DB_URL`。也可从仅当前用户可读的文件加载。请勿把包含密码的连接串写入项目、命令参数或工单。用户名和密码中的特殊字符需要 URL 编码。

- PostgreSQL 可用 `postgresql://reader:PASSWORD@db.example.org:5432/analytics?sslmode=verify-full`。
- MySQL 可用 `mysql://reader:PASSWORD@db.example.org:3306/analytics?sslmode=verify-full`。
- 非本机地址必须包含 `?sslmode=verify-full`，校验签发链和服务器名称。仅 `127.0.0.1`、`[::1]` 和 `localhost` 允许省略该参数。数据库地址与个人大盘的存储配置独立。

```sh
export SERVICECAT_EVIDENCE_DB_URL="$(cat "$HOME/.config/servicecat/readonly-db-url")"
npm run --silent evidence:db -- --run release-A
```

示例输出为 `{"dryRun":true,"rows":1,"samples":1}`。`rows` 是源记录数，`samples` 是仅在该批数据内合并后的样本数。演练会真实读取指定源库，不访问目标工作台。日志仅含摘要或错误类别。脚本不接受 SQL、表名、列名或任意上传地址。

每批最多 1000 条记录，查询额外读取一行来检测超限。解析输入、组装的批次和上传请求分别限制为 4 MiB。超限时请在源端拆分为不同批次，命令不会截取前 1000 行上传。

## 3. 确认后写入本机租户

1. 在目标租户打开「测试评估 → 分层评测 → 数据接入」。尚未启用时，由管理员点击「生成写入密钥」，将仅显示一次的密钥保存到工作区外、权限为 `0600` 的文件。已启用时使用现有写入密钥，轮换会使旧密钥失效。
2. 确认批次和目标租户。以下命令写入本机 4318 端口的 `north` 租户。默认工作空间须显式使用 `--tenant default`。
3. 刷新「分层评测」，选择相应基准批次，核对样本数、意图和回复指标。

```sh
npm run --silent evidence:db -- --run release-A --apply \
  --tenant north --port 4318 --token-file "$HOME/.config/servicecat/north-evidence-key"
unset SERVICECAT_EVIDENCE_DB_URL
```

接收端固定为 `http://127.0.0.1:<端口>/t/<租户>/api/evidence/ingest`，默认工作空间省略 `/t/<租户>`。端口默认 4318。上传禁用重定向，并拒绝启用 Node 环境代理的进程。写入使用与演练相同的查询和校验，重新读取源视图。如果需要严格复现，请固定源批次内容。

回执中的 `added`、`updated`、`unchanged` 按输入行计数。相同标识与内容重放时只增加 `unchanged`。演练不读取目标已有样本或租户配额，实际写入仍可能因目标批次冲突、容量不足或密钥失效而被拒绝。HTTP 401 请核对租户与密钥，HTTP 429 请稍后再试。超时或断连时先在工作台核对，再决定是否用相同输入重放。

## 可选的本机集成验收

[验收脚本](../scripts/verify-evidence-db.ts) 需要 Chrome 和一个**可丢弃的本机测试数据库**。测试账号需有创建与删除测试视图的权限。测试地址只接受 `127.0.0.1`，单次运行验证一种数据库。遇到已存在的同名对象会停止，不覆盖或删除该对象。

```sh
npm run build
export SERVICECAT_TEST_EVIDENCE_DB_URL="$(cat "$HOME/.config/servicecat/disposable-db-url")"
node --import tsx --test scripts/verify-evidence-db.ts
unset SERVICECAT_TEST_EVIDENCE_DB_URL
```

脚本创建合成视图、启动隔离工作台并新建测试租户。Chrome 在界面启用临时密钥，命令行完成演练、超限拒绝、导入与重放。随后浏览器核对批次、关闭写入并确认原密钥被拒绝。测试结束时清理本次创建的视图和临时工作台。这项验收不在默认测试中运行。
