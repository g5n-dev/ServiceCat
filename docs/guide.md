# ServiceCat 使用手册

[知识图谱、双路召回与重排](knowledge-rag.md) · [腾讯 ima、Dify 和 HTTP 接入](knowledge-providers.md) · [话轮编排与中断观测](turn-orchestration.md)

[返回项目首页](../README.md) · [English](../README.en.md) · [日本語](../README.ja.md)

[智能体辅助策略、权限与公开任务验证](agent-runtime.md)

[消歧、引导与分支](clarification.md) · [性能和回归](interaction-performance.md) · [设计说明](design.md) · [指标字典](metrics.md) · [用 CSV 对比两版策略](metrics.md#可复算示例) · [训练标注与导出](training.md)

在同一套工作台里设计智能体、配置语音和模型、接待访客、跟踪任务。每家企业有独立的员工账号、客户入口、会话、知识、模型连接和卡片模板。

[运行工作台](http://127.0.0.1:4318/studio#voice) · [客户咨询](http://127.0.0.1:4318/chat) · [创建租户](http://127.0.0.1:4318/studio#tenants) · [接入模型](models.md) · [功能验收清单](acceptance.md) · [验证报告](verification.md)

![语音交互中的意图提示、实时字幕和物流结果卡片](screenshots/meteor.png)

## 本机启动

已验证 macOS Apple Silicon、Node.js 25.8、Rust 1.98、Chrome、CMake、Clang、ffmpeg 和系统音色 Tingting。Node.js 至少需要 22.16。首次运行需要联网安装依赖并下载约 148 MB 的 Whisper 多语种 base 权重。若要用本机大模型，预先启动 Ollama 并安装 `qwen2.5:0.5b`，也可以进入工作台添加其他服务。

```sh
npm run local
```

启动脚本构建前端、校验权重并启动或复用本机 Rust 语音服务。新的默认工作区会探测本机 Ollama，初始密码文件存在时还会测试和配置本机语音。重启保留用户保存的模型选择。

- 打开 [员工入口](http://127.0.0.1:4318/studio)。默认管理员名为 `admin`，随机初始密码保存在项目的 `.data/admin-password`。建议首次登录后在「系统设置」中修改密码。重置后原登录失效，初始密码文件会移除。
- 打开 [客户入口](http://127.0.0.1:4318/chat) 选择「以访客身份咨询」。同一个浏览器可以同时打开员工工作台和客户页面。
- 输入「查询订单 SC20260519 的物流」查看进度卡。输入「取消订单 SC20260518」观察审批，在「业务操作」查看是否完成。内置订单和物流为本机示例，审批会改变本机订单状态。
- 在「语音交互」点击「测试语音链路」验证合成、转写和查询。使用「开始对话」前请允许浏览器访问麦克风。仿真默认会调用已授权的工具。需要模拟业务结果时，在「仿真调试 → 交互设置」勾选「使用沙盒」，点击「完成」，发送前核对「下一次会话 · 沙盒」。语音识别和合成仍使用配置的服务。
- 开发时可单独运行 `npm run dev`。生产构建用 `npm run build`，随后用 `npm start` 单独启动控制台。两种方式都需要另外启动 Rust 语音服务，具体步骤见 [模型与语音](models.md)。

## 运营助手与策略上线

[策略流程指引](strategy-workflow.md)串联偏好训练、调用调试、策略配置、验证评测、发布上线、指标观测与 A/B 实验。管理员可配置各类策略的可见步骤。A/B 实验使用离线分组回放。

管理员和运营登录[工作台](http://127.0.0.1:4318/studio#policies?tab=release)，点顶栏头像旁的「运营助手」小猫，输入「上线门禁最少样本改为 45」。助手列出当前值、建议值和变更说明。点「填入草稿」后可修改或取消，保存仍受原页面权限约束。普通坐席和客户没有这个入口。

- **阿里云 Token Plan** 由本人在 Claude Code 里交互使用。macOS 可双击 [servicecat-assistant.command](../scripts/servicecat-assistant.command)，也可在项目目录运行 `bash sdk/servicecat-assistant/start.sh`。首次在终端隐藏输入密钥，后续启动复用本机配置。在工作台选择「阿里云 Token Plan」，点「生成并复制指令」，粘贴到个人会话并确认读取与提交。工作台会显示配对进度和建议。密钥以明文保存在个人专用文件，权限为 `0600`。[接入说明与更换密钥](../sdk/servicecat-assistant/README.md)
- **工作台模型** 通过已启用的对话模型直接返回建议。切换前请核对模型名称和数据使用范围。两种方式都只共享当前输入、界面语言与页面类型，不会附带会话原文或工作区配置。请勿输入密钥和客户资料。

[助手入口](screenshots/assistant.png) · [阿里云 Token Plan 实测](screenshots/token-plan.png) · [本机模型生成的建议](screenshots/assistant-proposal.png) · [手机布局](screenshots/assistant-mobile.png)

[策略上线](http://127.0.0.1:4318/studio#policies?tab=release)按编辑、对比、检查、审批、发布、复验六步推进。租户管理员可启用门禁。启用后直接保存策略会被拦截。[发布与回滚说明](quality.md#策略上线门禁) · [流程截图](screenshots/release-process.png)

## 人工审批与端侧复核

管理员在「工作台 → 业务操作」打开[审批分支图和沙箱探索](human-review.md)，选择路径前可查看后继任务。端侧已经执行时，先[登记回执](../sdk/action-receipts.md)，核对外部流水后决定是否继续，原操作不会重放。

## 分角色登录大盘

管理员和运营从[监控大盘](dashboard.md)查看关键指标，点击「助手搭建」描述自己想看的数据。选好 1 到 6 项指标并预览后，再保存到个人首页。坐席收件箱直接显示待回复队列，客户继续进入咨询。

## 企业员工和发布版本

管理员在「系统设置 → 账户与角色 → 企业目录接入」生成租户专用令牌。[SCIM 2.0 接入](employee-directory.md)支持员工创建、资料更新、停用与登录撤销。LDAP、AD 和 Microsoft Graph 导出文件可用[同步工具](../sdk/directory-sync.md)预览差异并按需写入。

在「智能体与策略 → 策略管理 → [发布版本管理](strategy-workflow.md)」对比工作区版本，查看当次实验、申请和操作前备份。「快照与回滚」提供回归检查和恢复范围预览。

## 个人偏好和导航

在「运营配置」打开[卡片设计](http://127.0.0.1:4318/studio#cards/logistics.query)，或进入「提示词与话术 → [垫词 · 等待承接话术](http://127.0.0.1:4318/studio#quality?tab=phrase.waiting)」按智能体编辑等待提示。

从「数据管理 → 实时会话」查历史、做会话对比，从「工作台 → 语音交互」开始对话。声学与语义打断、按智能体设置的虚拟形象都在「智能体与策略 → 策略管理」。[查看菜单分组、角色权限与快捷键](navigation.md)

在登录页、客户入口、坐席或工作台顶栏点调色板，打开「外观与语言」。可选择翡翠、海蓝、紫罗兰、琥珀，使用浅色、深色或跟随系统，在简体中文和 English 之间切换。设置在当前浏览器按租户与账号保存，并同步同账号的其他标签页。初次登录沿用该租户登录页的偏好。界面语言不会改写客户消息、知识文章、提示词、业务数据或语音模型的识别语言。

![外观与语言面板](screenshots/preferences.png)

工作台中的返回箭头与浏览器后退、前进共享访问记录。从详情链接直接进入时，箭头返回对应模块首页。顶栏的链接图标可复制当前详情地址，接收方仍需拥有访问权限。按 ⌘K 或 Ctrl+K 搜索模块、子菜单、会话、消息、智能体和任务，用方向键和回车跳转。搜索消息正文或附件名会定位到对应气泡。链接中只携带会话编号和消息编号，点「查看完整会话」回到最新消息。

[查看历史消息定位示例](screenshots/message-link.png)

会话按客户和当前接待身份保存草稿。切页后返回可以继续编辑未发送的文字、打断设置、卡片和流程。离开语音页面会停止本地采音，返回后手动重新开麦。临时草稿只放在标签页内存，刷新、退出或关闭标签页前请先保存。

访客可用浏览器前进、后退切换咨询，找回当前登录期间各会话未发送的文字、附件和阅读位置。页面在内存中最多保留 60 条访问记录和 60 个阅读位置。浏览器历史中只存随机标识，刷新或换账号后不会凭此打开之前的对话。

实时更新暂停时会自动尝试恢复，也可以直接点「重新连接」。恢复后会补齐中断期间的消息。发送结果未确认时，保留原内容重试。服务会识别同一次提交，避免重复建单。编辑草稿再发送视为新消息。

[查看英文语音界面](screenshots/voice-en.png) · [打开语音识别配置](http://127.0.0.1:4318/studio#models?tab=asr)

## 双向接入

在[能力中心](http://127.0.0.1:4318/studio#capabilities)选择 HTTP、MCP、A2A 或 [OpenAI 兼容模型](http://127.0.0.1:4318/studio#models?tab=connect)。接入企业工具时可以先试调，再保存、授权给智能体并绑定意图。需要其他系统调用本租户客服时，管理员进入「对外服务」，绑定一个智能体后复制访问密钥和对应协议的地址。默认关闭，当前限本机服务间调用。

管理员可在「能力中心 → 管理连接器」统一维护地址和认证，让多个业务函数共用。支持 HTTP、MCP、A2A，可选免认证、Bearer、Basic 或自定义认证请求头。打开「测试评估 → 沙盒评估」，可为不同函数分别配置成功 JSON、失败或超时。未配置模拟结果时会阻止调用。详见[共享连接器和沙盒](connectors.md#共享连接器)。

[双向接入与管理 API](connectors.md) · [操作示例](screenshots/entry-settings.png) · [验收与待办](closure-audit.md)

## 高频意图发现

从[意图洞察 → 高频意图](http://127.0.0.1:4318/studio#insights?tab=discovery)查看反复漏识别或识别不准的问法。默认每 20 分钟回看本租户近 7 天的真实对话，同一智能体下至少 3 轮、跨 2 个会话才列为高频。管理员和运营可改条件、立即扫描、核对原轮次或将问法带入规则草稿。

[处理方法](quality.md#高频意图发现) · [隔离样本页面](screenshots/intent-discovery.png) · [扫描设置](screenshots/intent-discovery-settings.png)

## 分层评测与人工偏好

[打开分层评测](http://127.0.0.1:4318/studio#evaluations?tab=evidence) · [数据与规则协议](evidence.md) · [探针和批量接入](../sdk/README.md)

在「导入数据」选择日志或 SDK 文件，也可由管理员通过「从平台接口取数」读取已授权的只读 HTTP GET 接口。预览会按合并后的样本生成可计算指标和待补字段。核对后点「确认导入」打开评测结果。[查看取数和扫描步骤](evidence.md#从授权接口日志或-sdk-生成评测方案)

从一段录音开始，逐步追加 ASR、IVR、意图、打断、工具派发和播放日志。也可以导入 CSV、JSON、JSONL、表格、带 JSON 的日志和已完成的工作台会话。按实际可获得的证据显示各层指标，缺失值保留为空。对比批次时可以让 AI 小助手建议字段和关联，人工确认后再计入配对结果。

![分层评测依赖与配对结果](screenshots/evidence.png)

在「评测规则」同时管理批次门槛、按意图要求的标准答案与 AI 标签。可在编辑时检查答案覆盖范围，发布后保留版本和评测快照。进入「回复质检」逐条复核低置信度和误判。进入「偏好对齐」对同题不同回复投票，按问题划分训练与留出验证，达到一致率要求后由管理员决定是否发布排序建议。当前学习质检项的相对权重。尚未接入 DPO 参数微调或 RL 策略训练，在线对话模型保持不变。

[查看回复质检](screenshots/reply-checks.png) · [偏好对齐](screenshots/preference.png) · [窄屏评测图](screenshots/evidence-mobile.png)

## 训练数据

「评测与观测 → 质检与标注 → [训练标注](training.md)」支持 SFT 标准答案、单条评分、两两偏好、多条排序、多维评分、多轮轨迹和采样奖励。可以从「偏好对齐」带入已比较的两条回复。管理员可预览、下载 JSONL。原有挑战得分和质检结果不会自动写入训练集。

## 知识星图与主题约束

[打开知识星图](http://127.0.0.1:4318/studio#knowledge?tab=ontology) 查看文档所属分类、关键词、关联意图与调用能力。搜索实体或点选节点重新聚焦，右侧保留直接关系、方向和原文入口。可补充产品、概念、组织、流程和制度，建立依赖、包含、引用等关系。手动连线只用于整理知识，不会自动给智能体授权或发布文档。

![知识星图与右侧实体关系](screenshots/knowledge-map.png)

[深色模式](screenshots/knowledge-map-dark.png) · [手机布局](screenshots/knowledge-map-mobile.png) · [下拉选项](screenshots/knowledge-menu.png) · [日期筛选](screenshots/date-fields.png) · [展开日历](screenshots/calendar.png)

在[轮次观测](http://127.0.0.1:4318/studio#quality?tab=metrics)和[实验历史](http://127.0.0.1:4318/studio#quality?tab=policy)选择「自定义日期」。可只填一端，首尾两天都算在内。日期按浏览器所在地计算，「最近 24 小时」仍按连续时长计算。桌面 Chrome 可点日历图标或按 Alt + ↓，用方向键选日、Page Up 和 Page Down 翻月，按住 Shift 翻年。Enter 确认，Esc 取消。触屏沿用设备的日期选择器。

在[智能体](http://127.0.0.1:4318/studio#agents)的配置中开启「主题约束」。选择允许的意图子树，按优先级首次锁定主题。设置边界话术、偏离轮数和引导话术，使用 `{topic}` 代入名称。只处理同一主题内的有效请求，保留前置任务与审批要求。说「换个话题」重新选择，或直接要求转人工。在实时会话和轮次详情核对主题、排除项和连续偏离次数。已有智能体默认保持原配置。

## 评测挑战

在[会话对比](http://127.0.0.1:4318/studio#sessions?tab=compare)勾选「需关注」，点「分发评测」把轮次分给自己或同租户的员工。也可从[评测挑战](http://127.0.0.1:4318/studio#quality?tab=challenges)直接选题。支持单人、双人盲评和转派。按 1 通过、2 选问题、3 交给运营复核、S 稍后再评。分歧裁决后可以带上意见收录 Badcase。

在[标注统计](http://127.0.0.1:4318/studio#quality?tab=annotations)按员工查看提交量、用时样本、双评一致和独立裁决采纳，点人可以逐组回看。坐席仅能查本人。按 2 再按 1 至 4 直接提交问题，R 回到跳过的题，C 看上文。

管理员可以在「评测挑战 → 卡片通知」接入飞书或企业微信群机器人。运营按人、按事件配置，分发时选择本次通知的群。也可取消勾选，仅在工作台内分发。[设置与投递记录](quality.md#评测卡片通知)

[分发与积分规则](quality.md#评测挑战) · [选题分发](screenshots/challenge-dispatch.png) · [连续答题](screenshots/challenge-play.png)

## 系统 APM、会话 APM 和 Token 统计

在「评测与观测 → 链路追踪 → [系统 APM](http://127.0.0.1:4318/studio#trace?tab=system)」按模型、功能与结果筛选工作空间调用。在「外部模型调用」选择已导入的批次，查看模型、成功率、耗时与 Token。外部数据按每个样本一次调用统计，缺失值不计入分母。[字段与示例](evidence.md#模型调用与系统-apm)

从「实时会话」或「链路追踪」打开[会话 APM](http://127.0.0.1:4318/studio#trace?view=apm)。上方汇总当前会话的回复 P50、P95、模型调用、首个 Token 延迟和用量。选择轮次后，图中显示已记录的语音识别、意图、策略、任务、模型和语音合成依赖。点击节点可看具体事件，点击模型明细中的轮次可定位到对应调用。任务总历时包含审批和重试等待，本次执行耗时从最近派发开始计算。仅真实文本增量会产生新的首字延迟记录。

管理员可以在[用量与成本](http://127.0.0.1:4318/studio#billing)按今天、近 7、30 或 90 个自然日统计，交叉筛选功能和模型。功能包含会话回复、运营助手、评测分析和话术预览。当前租户的会话调用可直接定位到模型节点。平台管理员切到「全部租户」后，可对比各租户、合并同名模型，或查看租户、功能、模型的组合明细。跨租户报表只展示汇总值，预算和调用原文保留在原租户。

- 服务商返回用量时优先使用实报，明确的零保留为 0。仅有总数时按本地输入与输出的分词比例拆分。已知总数和一个分项时按差额补齐另一项。缺少总量和分项时，只对缺少的分项做本地估算，再计算合计。每次成功调用只记一次。
- 同一配置换过模型时，可在「筛选模型」中选择具体模型，或点击预算下的配置查看全部模型。删除配置后按短编号标记为「历史配置」。旧库同日混合记录只在留存事件能逐项核对所有计数时重新拆分，证据不足时保留原汇总和原标签。
- “≈” 表示含估算，“≥” 表示部分历史记录只能确定下限，“—” 表示缺少可用数据。上报情况和估算情况可重叠。例如一条没有回传用量的回复会同时属于「未上报」和「全量估算」。
- 本地计数使用独立线程运行的 o200k_base 分词器，包含发往模型的文本消息和上下文。极长输入、队列满或计数线程不可用时，按 UTF-8 字节数估算。图片、外部隐藏提示和不同模型的分词差异可能影响实际用量。个人 Token Plan 配对在建议提交成功后估算共享需求和建议，不读取个人会话历史。
- 用量包含本地估算。成本估算和预算拦截仅采用工作台模型实际返回的输入、输出分项，不计个人配对和本地估算。失败、沙盒模拟和本地规则不计入用量。数据按服务器本地自然日聚合，旧库仅补计留存的计量事件。
- `GET /api/usage/tokens` 查询当前租户，平台管理员可用 `?scope=all` 查询全平台，含停用租户的只读汇总。归档不可读时会返回 503，避免漏算。

[多意图拓扑](screenshots/session-apm.png) · [模型调用详情](screenshots/session-model.png) · [本租户统计](screenshots/token-usage.png) · [跨租户统计](screenshots/tenant-usage.png)

## 多会话对比

打开[会话对比](http://127.0.0.1:4318/studio#sessions?tab=compare)可直接查看最近两段对话。也可以在「实时会话」点「对比」，按顺序选 2 至 4 段。点「全部展开」并排看原话、意图和回复，点「展开耗时」查看各阶段耗时。同一句话出现在不同轮次时，切到「按原话对齐」。

[操作与指标口径](quality.md#多会话对比) · [选择会话](screenshots/session-picker.png) · [四段会话的耗时对比](screenshots/session-speed.png)

## 多意图与对话调优

在[意图管理](http://127.0.0.1:4318/studio#intents)打开「优先级管理」，设置同级顺序和父子依赖，用同一句话预览结果。[轮次观测](http://127.0.0.1:4318/studio#quality?tab=metrics)可以追到每项任务、临时插问和恢复的原请求。运营可将异常轮次收录成 Badcase，按完整意图顺序复测，并对比线上和候选策略。

在「未复核」中打开一轮，左边核对原话和回复，右边点意图筛选事件。按 `F` 标记问题，`S` 跳过，`⌘/Ctrl + Enter` 提交当前操作。保存后自动进入筛选范围内下一条待复核的对话。复核通过只记录质检结果，订单审批仍在「业务操作」页办理。

在[质检自动化](http://127.0.0.1:4318/studio#quality?tab=automation)设定通过率、回退数等六项指标，先只读预演，再决定是否开启定时复测和自动收录。实验可命名，点「评测历史」能找回当时的样本、阈值和明细。跨实验对比会单列新增、移除和修改的样本。

[操作示例与指标口径](quality.md) · [提示词与话术](http://127.0.0.1:4318/studio#quality?tab=scripts) · [策略对比评测](http://127.0.0.1:4318/studio#quality?tab=policy) · [Badcase 管理](http://127.0.0.1:4318/studio#quality?tab=cases)

![同轮三个意图的办理状态和任务链接](screenshots/turn-detail.png)

## 租户和权限

默认工作区的管理员承担平台管理职责。创建企业时指定标识、名称和该企业管理员的初始密码。企业以 `admin` 登录自己的工作台。平台能查看员工和会话数量，企业后台不提供跨租户会话切换。

| 角色 | 可以操作的内容 |
| --- | --- |
| 平台管理员 | 管理租户，发布、撤回共享知识，管理默认工作区 |
| 租户管理员 | 本企业的员工、模型线路和凭证、外部工具接入、任务审批、费用与运营配置 |
| 运营 | 选择已接入的模型与默认线路，配置语音打断、智能体、知识、卡片、意图、流程和策略，执行评测与版本管理 |
| 客服坐席 | 查看本租户会话与关联任务状态，人工接管、回复、恢复 AI 或结束会话 |
| 客户及访客 | 文字和语音咨询、查看个人历史、转人工，接收公开的业务卡片 |

管理员可在「系统设置」调整已创建员工的角色。变更会立即撤销旧登录和实时连接。交接管理员职责时，先提升另一名启用中的员工，再降级原管理员。客户账号不能直接改成员工。

客户与接管坐席可以双向发送图片、TXT、CSV 和 Markdown，每条最多 3 个文件，每个最多 2 MB。预览和下载需要当前账号仍有权查看该会话。

员工地址为 `/t/<企业标识>/studio`，客户地址为 `/t/<企业标识>/chat`。租户创建后不复制平台的模型或凭证。需由租户管理员按需接入语音及对话服务。租户可共用本机 Rust 服务和 Ollama 模型进程。停用会撤销原登录并关闭会话订阅和语音连接。重新启用后需要再次登录，原数据保留。

![平台管理独立租户和访问入口](screenshots/tenants.png)

## 运营操作

### 服务卡片

打开 [卡片设计](http://127.0.0.1:4318/studio#cards/logistics.query) 选择关联能力，拖动组件排序，绑定字段，预览不同物流状态和屏幕宽度。支持标题、文本、字段列表、可复制文本、进度条、时间线、操作按钮和分割线。可撤销编辑、保存草稿、发布、下线或恢复模板。发布时校验可用字段，每个能力同时只有一个生效模板。

运行时将成功结果中的公开字段绑定到消息。顾客接收已生成的卡片，后续改版不会改变旧消息。快捷按钮可以复制内容或发起新一轮提问。业务操作仍经过智能体授权、策略和审批。

![物流模板的组件树、实时预览和字段面板](screenshots/cards.png)

### 语音和意图

- [语音交互](http://127.0.0.1:4318/studio#voice) 的「交互设置」和实时会话的「会话操作」共享意图流星开关。设置按浏览器、租户和账号保存。标签来自当前意图的预测、修正、执行和完成状态。系统开启减少动态效果时改为静态标签。客户界面隐藏内部判断与模型配置。
- [打断策略](http://127.0.0.1:4318/studio#voice?tab=interruptions) 将声学检测和语义判断放在同一条策略中。联合打断会先暂停，附和确认后续播，纠正或新问题会打断。即时模式在检测到说话时打断。关闭后按序处理。停播不会自动撤销已提交的外部操作。
- 运营可标注模拟表达并回放候选修改。独立验证使用 8 个合成场景。管理员可在「策略上线 → 配置门禁」开启「保护打断策略」，当保存或回滚工作空间会导致原本通过的场景失败时，系统将阻止这次操作。[联合打断与策略回放示例、Personal Agent 扩展范围](agent-evolution.md)
- 实时音频由 AudioWorklet 采集，经已登录的 WebSocket 传入 Rust。Rust 执行流式重采样、语音活动检测、分段，调用 whisper.cpp 转写并调度系统 TTS。中文语义打断采用可配置词组和规则。未接入语音模型时，网页可回退到浏览器提供的识别和朗读，取决于浏览器与系统。
- [实时会话](http://127.0.0.1:4318/studio#sessions) 展示消息、意图、工具结果和关联链路。任务支持暂停、重试、审批及撤销等受限操作。对无法确认结果的外部写操作，需人工核实。回放读取已保存的事件。

[打断配置截图](screenshots/interruptions.png) · [实时会话截图](screenshots/sessions.png) · [客户截图](screenshots/customer.png)

### 知识管理

[企业知识](http://127.0.0.1:4318/studio#knowledge) 提供编辑、文件导入、企业推送、接口拉取、检索测试、发布与撤回。平台共享内容仅对外提供已发布版本，企业内容只在当前租户检索。匹配程度相近时优先使用租户知识。支持对照线上内容审核一批草稿，并仅发布选中版本。客服消息保留引用标题。

[企业接入协议和示例](knowledge.md)

![知识草稿和正式版本](screenshots/knowledge.png)

## 运行结构

```mermaid
flowchart LR
  Studio[员工工作台] --> API[Node.js 服务 4318]
  Chat[客户入口] --> API
  API --> Auth[按路径选择租户并校验登录与角色]
  Auth --> Runtime[意图识别与任务调度]
  Auth -->|PCM WebSocket| Voice[Rust 语音服务 4321]
  Voice --> Whisper[Whisper 与系统合成]
  Runtime --> Data[(各租户 SQLite 和凭证)]
  Runtime --> Library[(已发布的平台知识)]
  Runtime --> Tools[内置能力 / HTTP / MCP / A2A]
  Runtime --> Model[Ollama / 兼容模型接口]
  Runtime -->|按角色过滤的 SSE| Studio
  Runtime -->|个人消息与结果卡片| Chat
```

控制台和 Rust 服务默认只监听本机回环地址。默认数据目录为 `.data`，子租户保存在 `.data/tenants/<标识>`。停止服务后备份整个数据目录，须同时保护主密钥、密文、登录库和业务数据。租户独立数据库和服务内权限适合本机联调，当前进程和硬件仍共享。

- `PORT`、`SERVICECAT_VOICE_PORT`、`SERVICECAT_DATA` 分别调整控制台端口、语音服务端口、数据目录。模型和凭证在管理页配置后持久化，正常运行无需在环境变量中放模型密钥。
- `SERVICECAT_DEMOS=0` 关闭新工作区的预置示例会话。内置订单能力仍使用模拟数据。设置 `SERVICECAT_DETECT=0` 关闭首次本机模型探测。
- 默认工作区可配置 `SERVICECAT_WEBHOOK_KEY` 启用本机 `POST /api/webhook`，使用 Bearer 认证。首次发送 `{"agentId":"mia","text":"查询昨天订单"}`，后续携带返回的 `sessionId`。子租户不会继承该接入。
- 本机版的电话、数字形象及物流数据用于仿真。尚未对接真实外呼、物流、企业生产接口、支付结算或公网多副本部署。对话模型用量按租户和模型累计，预算按当前单价估算。首次升级从数据库中仍保留的事件补计，无法恢复此前已清理的用量。

## 验证

[架构复查与故障回归](architecture-audit-2026-12-16.md)记录了模块依赖、事务恢复、沙盒与连接器隔离和剩余风险。`npm run verify:architecture` 会检测反向依赖、无法解析的本地代码引用和依赖环。`npm run verify` 已将此检查放在构建与测试之前。

语音后端按职责分工。浏览器采集音频和控制播放。[Node 语音网关](../server/voice.ts)校验身份、租户与会话，按配置选择识别服务，并判断语义打断、附和词和策略。它将 PCM 交给 [Rust 服务](../voice/src/main.rs)重采样、检测语音和切分轮次。本机还提供 [Whisper 转写、系统语音合成](../voice/src/providers.rs)与[录音声学分析](../voice/src/analyze.rs)。意图、任务审批、[知识鲜度与复核](knowledge.md#按鲜度召回与复核)、模型调度和数据持久化由 TypeScript 服务负责。

Rust 的语音活动检测使用起话确认、稳定讲话、结束确认与静音四种状态，参考 [Pipecat 的 VAD 状态设计](https://github.com/pipecat-ai/pipecat/blob/main/src/pipecat/audio/vad/vad_analyzer.py)。当前实现为独立 Rust 能量检测，支持自适应底噪和续话阈值比例。比例范围 0.5 至 1，默认 1，调低可保留较轻的尾音，也可能在噪声中推迟断句。运行 `npm run rust:verify` 会检查格式、严格 Clippy、单元测试和独立进程的 HTTP 与 WebSocket 行为，Apple Silicon 另验 Metal。本机完整验收需要 FFmpeg、Whisper base 权重和 macOS 中文音色。安装 Python 3 和 `rustup component add llvm-tools-preview` 后，运行 `npm run rust:coverage -- --include-ignored` 可生成 CPU 行覆盖率明细。[逐项报告](rust-results.json)

```sh
npm run verify:architecture
npm run verify
npm run verify:local
npm run verify:interactions
npm run test:coverage:server
npm run test:coverage:assistant
npm run rust:coverage:check
npm run verify:layout
npm run verify:timer
npm run bench -- 400 16
npm run bench -- 1600 64 --split
npm run bench:browser -- 25 4
npm run --silent bench:performance -- 3 > performance.json
npm run voice:bench
npm run voice:config-bench
npm run voice:concurrent
npm run bench:events
./node_modules/.bin/tsx scripts/bench-reviews.ts
```

`bench -- 1600 64 --split` 让独立 Node 进程模拟 64 路并发，分别为 1,600 个会话执行创建、临时意图预测和正式提问。通过请求编号对齐客户端发送、服务端接收与完成，以及客户端读取结果的时刻。查看[分进程实测、回归用例与限制](deep-audit-2026-12-16.md)。

浏览器性能测试需要本机 Chrome。`bench:browser` 的前两个参数依次为每组的计时轮数和同时在线的访客、坐席组数，可再传一个正整数作为各方向页面可见 P95 上限，单位为毫秒。`bench:performance` 依次运行多档 HTTP 并发、嵌套任务、实时推送、标注统计、浏览器双端收发和长会话。内置订单使用临时库，不调用企业接口。查看[性能数据和复测说明](performance-2026-12-15.md)。

Rust 覆盖门禁需要安装 `rustup component add llvm-tools-preview`，执行完整 CPU 测试并检查服务二进制可执行源码行是否全部命中。Node 覆盖率使用内置 TypeScript 转换与 V8，服务端和运营助手分别统计。[实测结果与边界](verification.md)

常规验证使用临时数据库和独立的浏览器测试端口 4527。完整本机验证需要在本机运行 Rust 语音服务、Ollama 和已安装的对话模型。布局检查覆盖中英文与 6 种窗口尺寸。定时复测使用临时工作区，实际等待约 1 分钟。使用 `npm run screenshots` 从隔离的演示工作区重新生成文档截图。示例人物头像来自 [Random User](https://randomuser.me/)，前端使用本机静态文件。对外部署时应替换为自有品牌资源。

全链路交互验收使用 `npm run verify:interactions`。准备好 Chrome、Python 3、Rust、系统音色和已加载对话模型的本机 Ollama，首次运行前执行 `npm run voice:prepare`。默认使用当前源码单独启动语音服务，Chrome 分成三个独立工作区运行。可通过 `SERVICECAT_E2E_SHARDS` 设置 1 至 8 个分片，或用 `SERVICECAT_VOICE_PORT` 显式复用兼容服务。测试失败、跳过、缺失轨迹或页面断言、清单中有未命中或未登记的请求，都会使验收失败。详见[界面问题与修复截图](ui-audit-2026-12-15.md)、[逐项交互记录](interaction-coverage.md)和[架构复查](code-quality-2026-12-15.md)。
