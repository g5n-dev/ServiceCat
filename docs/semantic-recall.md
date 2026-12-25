# 知识同义问法的召回与验收

在「知识库 → 检索测试」输入「登录口令忘了」。发布的文章若以「重置密码」为题，即使两句没有共用的相邻字符对，也可以返回原文和来源。命中项旁的“本地语义”或“私有语义”显示编码器来源和余弦相似度。若同时发布一份正文不同的「密码找回」，近似度接近时页面提示人工核实，访客不会收到任意挑选的答案。

## 候选如何进入对话

1. [知识服务](../server/knowledge.ts)先在本租户和平台两库检索原问法。常规查询独立取词法和向量候选，再进行[图谱扩展与融合重排](knowledge-rag.md)。原问法存在暂停项且没有有效命中时，不使用其他问法绕过暂停。「包邮」「营业时间」等严格别名继续只查完整标题或完整关键词。
2. 向量通道对问题和已发布的标题、关键词做相似度比较。[本地编码器](../server/knowledgeEmbedding.ts)从 18 组自编客服问句统计相邻 2–4 字在各主题中的分布，降低跨主题共有片段的权重。未覆盖的商品名等字面限定必须相同。主轴低于 0.90、孤立的通用词和余弦低于 0.92 的问法不进入本地候选。该模型只覆盖常见客服话题，不具备开放域语义理解能力。
3. [索引](../server/knowledgeIndex.ts)按标准化标签共享向量。关键词相似度选文档，正文词法重合度选段落。按原有发布版本、复核周期和租户规则排序，每库保留至多 5 篇，合并后至多 8 篇。草稿不会进入索引。另一进程发布、复核、撤回后沿用 SQLite 变更日志。过期时直接检查请求时间。
4. [答复判定](../server/knowledgeQuery.ts)不把余弦当作正确概率。首项余弦低于 0.88，或与另一篇不同正文的语义候选相差不到 0.03 时，转入人工核实提示，不交给生成模型补答。0.03 是保守的冲突保护值，尚未按真实租户数据校准。已确认的答复仍须通过授权的 `knowledge.query` 任务，任务结果记录文档版本及 `semantic.model`、`semantic.cosine`，交付前再次确认来源。
5. 管理员和运营使用 `POST /api/knowledge/search`，请求体为 `{"query":"登录口令忘了","explain":true}`。返回的 `semanticReview` 标记需人工核实的语义候选，`semanticStatus` 分开显示租户和平台的状态。启停或更换私有词向量包并重启后，检索版本改变，旧解释需重新检索。

## 按库选用私有词向量

默认不发网络请求，不持久化问题向量。自备词向量包放在对应知识库的 SQLite 同级目录，文件名为 `tenant-knowledge-vectors.json` 或 `platform-knowledge-vectors.json`。每个租户只读自己的文件和公共平台索引。停服或在维护窗口原子替换文件，重启读取。使用 `{"enabled":false}` 关闭该库的语义补召回，移除文件恢复默认。私有模式替换本库的内置模型，标题、关键词和查询均对匹配的不同子词向量求和并归一化。仅有词表未覆盖的问法无法召回。

可显式调用 OpenAI 兼容的嵌入接口，**只向已获批准的端点发送独立审核过的词表**。脚本不读取会话和工作区，不在对话时调用嵌入服务。使用前先确认数据授权。下面的地址是假设本机已部署的服务，模型名须与实际部署一致。

```sh
umask 077
work=$(mktemp -d)
printf '%s\n' '["出港","离岸","靠岸"]' > "$work/terms.json"
SERVICECAT_VECTOR_URL=http://127.0.0.1:8000/v1/embeddings \
SERVICECAT_VECTOR_MODEL=local-embedding SERVICECAT_VECTOR_THRESHOLD=0.95 \
node --import tsx scripts/export-knowledge-vectors.ts "$work/terms.json" "$work/vectors.json"
```

密钥按需从环境变量 `SERVICECAT_VECTOR_KEY` 读取。脚本分批发送，每批最多 32 个词，禁止重定向，超时 15 秒。仅允许 HTTPS 或本机 HTTP，不覆盖已有文件。先用该领域的正反样本验证，再把输出作为私有包安装。示例阈值仅演示导入。

```json
{"version":1,"threshold":0.95,"vectors":{"出港":[1,0],"离岸":[0.99,0.01],"靠岸":[0,1]}}
```

该例只演示格式。候选阈值范围 0.5–1，低于自动答复门槛时仅扩充待复核候选。每包不超过 16 MiB、8,192 个词、100 万个数，每词归一化后至多 24 个字符，向量维度统一为 2–2,048。标签索引另限 200 万个浮点数，约 8 MB 数值区，不含发布列表和 JS 结构。向量包不可用或索引容量超限时整库仅走词法，解释状态分别为 `unavailable`、`capacity`。容量超过后需缩减词表维度或标签量并重启重建。

## 公开中文客服问句的选型

使用 [MTEB BQ 固定版本](https://huggingface.co/datasets/mteb/BQ/tree/3b4fd209dbf361fa5be8344772729b93ca6af5b7) 的银行客服句对，三个文件校验值见[准备脚本](../scripts/prepare-knowledge-bq.py)。未随项目分发原始问句或其派生权重。数据使用与发布请先核对来源许可。**下表只测 BQ 私有模型**，不能据此推算内置模型、真实业务命中率、自动答复准确率或电话时延。

- 训练集 100,000 对，仅用正例学习跨句子词共现矩阵。取至多 4,096 个 1–3 字特征，截断 SVD 去掉首个公共方向，保留 95 维。固定随机种子 2026。
- 原验证集和测试集各 10,000 对。去掉空句、归一化后相同的句对、标题超过 100 字的样本，以及句子与更早分组重复的样本。每组内也按原顺序去重。验证保留 2,480 对，测试保留 2,224 对。
- 每对独立建只有一个标题的索引，第一句作查询，第二句作候选标题，正文使用无词法信息的占位符。在验证集从 0.50 到 0.98 每隔 0.02 测一次，以负例误收率不超过 5% 为约束，最大化 F1，同分选更高阈值。选出 0.88，验证集误收 74/1,495、召回 247/985。冻结阈值后才读独立测试集。

| 独立测试 | 正例命中 / 914 | 负例误收 / 1,310 | 精确率 | 召回率 | 误收率 | F1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 词法 | 89 | 36 | 71.20% | 9.74% | 2.75% | 0.1713 |
| 开箱默认，使用内置向量 | 89 | 36 | 71.20% | 9.74% | 2.75% | 0.1713 |
| 词法优先、BQ 私有向量补召回 | 219 | 63 | 77.66% | 23.96% | 4.81% | 0.3662 |

默认内置向量在这组银行问句上没有增加命中。换用 BQ 私有向量后补回 130 个正例，同时多误收 27 个负例，仍漏掉 695 个正例。涉及退款、隐私或安全等高风险问题，应采用更严格的领域阈值并验证错误成本。这里测到的最优值仅限本次候选网格和误收约束。

把 914 个正例的第二句放在同一个索引时，在前五位找到原配对的数量由 85 增至 143，首位找到的数量由 50 增至 81。其他候选与查询是否相关没有标注，此项仅核对原配对。预热后轮换测量 5 轮，每轮查询 914 次，取各轮分位数的中位数。纯索引 P50 由 0.020 增至 0.099 ms，P95 由 0.050 增至 0.168 ms。更多候选需要更多计算。以上均未计网络、模型调用和 SQLite。见[阈值曲线与逐轮数据](benchmarks/knowledge-bq.json)。

另用 [12c3bc5](https://github.com/g5n-dev/ServiceCat/commit/12c3bc53f2f1c51eb592a1440ccda13a09d69c4d) 对照内置模型下的词法命中路径。3,000 篇、54 组检索与暂停检查结果一致。含 SQLite 变更检查的 41 组轮换查询中，P50 为 1.3511 → 1.0869 ms，P95 为 1.6883 → 1.4835 ms。不同运行可能波动，不以单次结果宣称提速。见[逐次记录](benchmarks/knowledge-lexical.json)。

## 复测

以下命令从已安装锁定依赖的项目根目录运行。公开数据独立放在临时目录，准备阶段联网。测量使用 Node 24.22.3、Python 3.12 和单线程数值库。语义导入测试只连接本地模拟服务。

```sh
node --import tsx --test --test-concurrency=2 tests/knowledge*.test.ts
npm run build
PW_CHANNEL=chromium npm run e2e -- tests/knowledge-semantic.spec.ts
work=$(mktemp -d)
python3 -m venv "$work/venv"
"$work/venv/bin/python" -m pip install pyarrow==20.0.0 numpy==2.3.5 scipy==1.17.0 scikit-learn==1.8.0
OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 "$work/venv/bin/python" scripts/prepare-knowledge-bq.py "$work"
node --import tsx scripts/bench-knowledge-bq.ts "$work" > "$work/result.json"
mkdir "$work/base"
git archive 12c3bc5 | tar -xf - -C "$work/base"
ln -s "$PWD/node_modules" "$work/base/node_modules"
node --import tsx scripts/bench-knowledge-index.ts "$work/base" > "$work/lexical.json"
```

准备脚本产生的 `vectors.json` 中 0.90 是初始占位值。复测脚本输出的 `selected-vectors.json` 才包含选定的 0.88。该包仅用于离线复现，未随项目发布。要在业务中采用同样的方法，请使用已获授权的领域数据重新训练，并独立确认误收率。加载其他模型时，自动答复仍有独立的 0.88 最低门槛。

[单元与真实会话测试](../tests/knowledge-semantic.test.ts)覆盖产品、型号、会员、否定范围、草稿、跨连接发布、暂停、撤回、歧义和配置变更。[浏览器用例](../tests/knowledge-semantic.spec.ts)核对检索解释和不突出冲突答案。[离线导入测试](../tests/knowledge-embedding-export.test.ts)核对响应乱序、重复编号和发往外部明文 HTTP 的拒绝。
