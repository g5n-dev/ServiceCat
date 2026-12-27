# 浏览器交互路径记录

Chrome 轨迹共 499 份，其中 0 份包含测试失败。在未报错的轨迹中，204/204 类页面 HTTP 请求收到 2xx。
已排除 3879 次无页面来源的请求和 96 次模拟、中断或缺少连接证据的请求。另有 0 次页面请求未列入清单。

按方法与路径模板统计，省略租户前缀和 /api，客户入口保留 /client。同一路径上的多个按钮、请求体、权限和错误分支合并统计。
表内文件用于定位调用页面的测试。路径命中不能单独证明每一项业务结果正确。WebSocket 与纯前端操作需另查场景断言。

## 逐场景检查

每行是一份测试轨迹。操作数统计点击、输入、选择、拖拽、按键等调用，页面断言仅统计浏览器执行的 expect。
请求种类按该场景中收到 2xx 的路径去重，包含页面初始化。失败场景仅在此表展示，不贡献下方的请求覆盖。

| 结果 | 场景 | 操作数 | 页面断言 | 请求种类 | 用例 |
| --- | --- | ---: | ---: | ---: | --- |
| 通过 | 洞察可以查看示例来源、按归因筛选并打开空白规则草稿 | 5 | 3 | 3 | [admin.spec.ts:36](../tests/admin.spec.ts#L36) |
| 通过 | 管理员创建坐席、校验密码一致性、停用和启用账户 | 16 | 6 | 6 | [admin.spec.ts:5](../tests/admin.spec.ts#L5) |
| 通过 | 单价和预算更新并重新加载，最后恢复测试工作空间 | 5 | 3 | 5 | [admin.spec.ts:50](../tests/admin.spec.ts#L50) |
| 通过 | 声学参数与语义词表支持场景验证、冲突拦截、持久化和恢复默认 | 8 | 7 | 4 | [admin.spec.ts:72](../tests/admin.spec.ts#L72) |
| 通过 | 连续标注支持键盘跳回、两键归因和下一组；每位评审每题只计一次 | 9 | 8 | 5 | [annotation-stats.spec.ts:117](../tests/annotation-stats.spec.ts#L117) |
| 通过 | 按员工统计有效答题和独立裁决，未揭盲的票不显示，名单下钻经返回恢复，坐席只能查本人 | 9 | 17 | 5 | [annotation-stats.spec.ts:39](../tests/annotation-stats.spec.ts#L39) |
| 通过 | 多步审批图核对后继，缩放与节点选择不会调用任务，跳转后可返回 | 8 | 6 | 5 | [approval-dag.spec.ts:189](../tests/approval-dag.spec.ts#L189) |
| 通过 | 审批分支预览不提交，登记回执后标记异常不重放撤单，刷新保留审核记录 | 21 | 30 | 12 | [approval-dag.spec.ts:73](../tests/approval-dag.spec.ts#L73) |
| 通过 | 审批分支预览不提交，登记回执后确认端侧结果不重放撤单，刷新保留审核记录 | 16 | 25 | 12 | [approval-dag.spec.ts:73](../tests/approval-dag.spec.ts#L73) |
| 通过 | 员工会话的附件通过订阅链接按需下载，刷新后仍与上传字节一致 | 7 | 17 | 6 | [attachments.spec.ts:6](../tests/attachments.spec.ts#L6) |
| 通过 | 窄屏英文编辑器可用，远端编辑冲突保护本地内容 | 11 | 7 | 4 | [badcases.spec.ts:59](../tests/badcases.spec.ts#L59) |
| 通过 | 从事件还原历史轮次，手动复测和修正，正式用例与重复收录互联 | 19 | 17 | 7 | [badcases.spec.ts:6](../tests/badcases.spec.ts#L6) |
| 通过 | 从轮次、会话和事件取消收录后回到来源，直接打开链接则回列表 | 11 | 15 | 3 | [badcases.spec.ts:97](../tests/badcases.spec.ts#L97) |
| 通过 | 对照原轮和改写，插问查单后接回原审批，编辑规则往返保留草稿且无业务写入 | 11 | 22 | 4 | [branch-replay.spec.ts:41](../tests/branch-replay.spec.ts#L41) |
| 通过 | 窄屏回放失败可重试，转人工后停止追问，还原并移除追问清除结果 | 9 | 11 | 4 | [branch-replay.spec.ts:80](../tests/branch-replay.spec.ts#L80) |
| 通过 | 手机卡片画布和属性面板可以切换，预览进度与字段不超出可视宽度 | 4 | 4 | 3 | [cards.spec.ts:107](../tests/cards.spec.ts#L107) |
| 通过 | 物流卡支持实时字段绑定、修改进度、拖动排序、复制、删除与恢复模板 | 13 | 16 | 3 | [cards.spec.ts:4](../tests/cards.spec.ts#L4) |
| 通过 | 保存知识卡草稿、发布到访客会话、停用后保留历史消息卡片 | 30 | 16 | 13 | [cards.spec.ts:40](../tests/cards.spec.ts#L40) |
| 通过 | 单人评测仅转派未交题，坐席只见自己的任务，终止后刷新仍停止收票 | 8 | 16 | 6 | [challenge-lifecycle.spec.ts:6](../tests/challenge-lifecycle.spec.ts#L6) |
| 通过 | 窄屏从轮次观测只分发匹配项，核对上文，待复核经裁决不奖励积分 | 14 | 12 | 9 | [challenge-review.spec.ts:114](../tests/challenge-review.spec.ts#L114) |
| 通过 | 同一漏识别从三列分发，双人独立作答、回访跳题、分歧裁决和 Badcase 人工收录 | 31 | 19 | 9 | [challenge-review.spec.ts:6](../tests/challenge-review.spec.ts#L6) |
| 通过 | 内容一致也标明问题列，差异与需关注互斥，分发包含整行且跳过缺轮 | 8 | 17 | 4 | [compare-attention.spec.ts:30](../tests/compare-attention.spec.ts#L30) |
| 通过 | 对比只渲染首批行时，分发仍包含后续轮次且不超过初始选择上限 | 1 | 4 | 4 | [compare-attention.spec.ts:69](../tests/compare-attention.spec.ts#L69) |
| 通过 | MCP 与 A2A 分协议绑定及发现，试调使用固定端点，卡片不得替换地址 | 23 | 14 | 7 | [connection-binding.spec.ts:174](../tests/connection-binding.spec.ts#L174) |
| 通过 | HTTP 能力绑定只存相对路径，更换连接器与解除绑定均不转发旧令牌 | 42 | 24 | 5 | [connection-binding.spec.ts:50](../tests/connection-binding.spec.ts#L50) |
| 通过 | 事件流无声断开时自动重连，有心跳或有效增量时保持连接 | 1 | 6 | 3 | [connection-recovery.spec.ts:118](../tests/connection-recovery.spec.ts#L118) |
| 通过 | 后台冻结不反复重连，回到前台后恢复心跳检查 | 1 | 3 | 3 | [connection-recovery.spec.ts:138](../tests/connection-recovery.spec.ts#L138) |
| 通过 | 损坏的快照、增量和 token 不覆盖当前页面，逐次重新获取快照 | 1 | 24 | 3 | [connection-recovery.spec.ts:159](../tests/connection-recovery.spec.ts#L159) |
| 通过 | 移动端断连保留草稿，手动重连补齐离线期间的消息，不刷新页面 | 2 | 7 | 3 | [connection-recovery.spec.ts:17](../tests/connection-recovery.spec.ts#L17) |
| 通过 | 只有心跳没有首个快照时保留握手时限，重连成功后再显示工作空间 | 0 | 4 | 3 | [connection-recovery.spec.ts:183](../tests/connection-recovery.spec.ts#L183) |
| 通过 | 首次获取身份遇到临时故障，不误退登录，自动恢复原链接 | 0 | 4 | 3 | [connection-recovery.spec.ts:4](../tests/connection-recovery.spec.ts#L4) |
| 通过 | 访问不存在的租户时说明原因，不展示登录或反复请求 | 1 | 2 | 0 | [connection-recovery.spec.ts:66](../tests/connection-recovery.spec.ts#L66) |
| 通过 | 通过界面创建共享连接器，两个函数分别授权并触发，修改一次连接器后同时换到新地址和凭据 | 62 | 15 | 10 | [connection-reuse.spec.ts:8](../tests/connection-reuse.spec.ts#L8) |
| 通过 | 窄屏管理 MCP 与 A2A 端点，显示引用、停用和重新启用，解除关联后才可删除 | 20 | 17 | 5 | [connections.spec.ts:140](../tests/connections.spec.ts#L140) |
| 通过 | 管理员轮换连接器凭据、切换认证并清除，真实本地 HTTP 请求只携带当前凭据 | 36 | 18 | 4 | [connections.spec.ts:43](../tests/connections.spec.ts#L43) |
| 通过 | 直达能力配置保存后保留分类，直接启用已绑定的意图，无需新建重复规则 | 4 | 6 | 5 | [connector-onboarding.spec.ts:170](../tests/connector-onboarding.spec.ts#L170) |
| 通过 | 注册能力、授权指定智能体并绑定多个意图，沙盒试聊由用户发送且不访问外部服务 | 35 | 40 | 8 | [connector-onboarding.spec.ts:8](../tests/connector-onboarding.spec.ts#L8) |
| 通过 | MCP 从发现工具到 Schema 校验、确认试调和保存，试调不落库 | 15 | 8 | 6 | [connector-setup.spec.ts:177](../tests/connector-setup.spec.ts#L177) |
| 通过 | 管理员从 A2A 发现、试调、授权和意图映射到会话审批，GET 草稿试调不保存 | 35 | 13 | 14 | [connector-setup.spec.ts:8](../tests/connector-setup.spec.ts#L8) |
| 通过 | 本机模型在当前上线页生成门禁建议，仅人工确认后保存 | 7 | 3 | 5 | [copilot-local.spec.ts:4](../tests/copilot-local.spec.ts#L4) |
| 通过 | 模型接入引导到运营助手，不传递套餐密钥，剪贴板写入失败可手动复制 | 6 | 7 | 6 | [copilot.spec.ts:113](../tests/copilot.spec.ts#L113) |
| 通过 | 通知、候选策略和质检建议分别进入目标编辑器，不自动保存或试发 | 14 | 40 | 8 | [copilot.spec.ts:148](../tests/copilot.spec.ts#L148) |
| 通过 | 运营可接收建议但不能填入管理员门禁，坐席和客户看不到运营助手 | 4 | 17 | 8 | [copilot.spec.ts:190](../tests/copilot.spec.ts#L190) |
| 通过 | 取消配对后迟到的建议不可填入草稿，原始需求可用于下一次配对 | 4 | 12 | 5 | [copilot.spec.ts:224](../tests/copilot.spec.ts#L224) |
| 通过 | 生成回执中断后手动重试保留需求，新指令替换旧授权，异处重新配对后可恢复编辑 | 4 | 8 | 5 | [copilot.spec.ts:272](../tests/copilot.spec.ts#L272) |
| 通过 | 轮询暂时中断后收到只读指引，修改需求再填入建议，前进后退互不覆盖同页未保存草稿 | 11 | 30 | 7 | [copilot.spec.ts:320](../tests/copilot.spec.ts#L320) |
| 通过 | 取消失败后收起再打开不接收旧建议，取消回执丢失可再次确认撤销 | 8 | 17 | 5 | [copilot.spec.ts:367](../tests/copilot.spec.ts#L367) |
| 通过 | 前次剪贴板授权迟到，不隐藏当前配对的手动复制指令 | 6 | 2 | 6 | [copilot.spec.ts:413](../tests/copilot.spec.ts#L413) |
| 通过 | 窄屏配对可取消，配对码不可复用，管理员确认后只填入上线门禁草稿 | 11 | 26 | 6 | [copilot.spec.ts:79](../tests/copilot.spec.ts#L79) |
| 通过 | 浏览器缺少剪贴板时可手动复制任务编号与直链，重新打开只定位原任务 | 7 | 12 | 3 | [copy-recovery.spec.ts:16](../tests/copy-recovery.spec.ts#L16) |
| 通过 | 剪贴板拒绝后可复制知识示例和评测接入地址，关闭上层对话框保留原操作 | 8 | 12 | 6 | [copy-recovery.spec.ts:51](../tests/copy-recovery.spec.ts#L51) |
| 通过 | 上次复制权限迟到被拒绝，不干扰第二次已成功的复制 | 2 | 3 | 4 | [copy-recovery.spec.ts:82](../tests/copy-recovery.spec.ts#L82) |
| 通过 | 转人工前填好的草稿和附件也保留收件方，改回 AI 或结束再新建时不会自动提交 | 9 | 15 | 5 | [customer-handoff.spec.ts:137](../tests/customer-handoff.spec.ts#L137) |
| 通过 | 320 像素英文窄屏能直接重新转人工，按钮可触达且不截断 | 8 | 6 | 5 | [customer-handoff.spec.ts:183](../tests/customer-handoff.spec.ts#L183) |
| 通过 | 访客发给人工的消息尚未到达时恢复 AI，保留原稿和附件，重新转人工后只送达一次 | 14 | 19 | 13 | [customer-handoff.spec.ts:7](../tests/customer-handoff.spec.ts#L7) |
| 通过 | 人工接待期间编辑的草稿在恢复 AI 后必须确认接收方，发送过程中切换回人工也不能误投 | 7 | 11 | 6 | [customer-handoff.spec.ts:95](../tests/customer-handoff.spec.ts#L95) |
| 通过 | 保存连接中断后草稿可继续编辑并重试，迟到的写入回包不会重复提交 | 6 | 9 | 4 | [dashboard-editor.spec.ts:119](../tests/dashboard-editor.spec.ts#L119) |
| 通过 | 另一窗口切换了同角色账号，即使版本相同也不能把原草稿写入新账号 | 5 | 5 | 4 | [dashboard-editor.spec.ts:157](../tests/dashboard-editor.spec.ts#L157) |
| 通过 | 仅修改大盘指标不会把本次筛选写入个人默认时间，也不重置当前筛选 | 4 | 8 | 5 | [dashboard-editor.spec.ts:16](../tests/dashboard-editor.spec.ts#L16) |
| 通过 | 个人大盘移除所有指标时提示如何恢复，重新添加一项后可以保存 | 9 | 7 | 5 | [dashboard-editor.spec.ts:181](../tests/dashboard-editor.spec.ts#L181) |
| 通过 | 另一窗口已保存，退出冲突预览再编辑会读到新版本，仍可正常提交 | 11 | 9 | 5 | [dashboard-editor.spec.ts:33](../tests/dashboard-editor.spec.ts#L33) |
| 通过 | 冲突重载失败保留草稿并阻止覆盖，重试成功后才替换为最新布局 | 6 | 10 | 4 | [dashboard-editor.spec.ts:63](../tests/dashboard-editor.spec.ts#L63) |
| 通过 | 历史前进后退只恢复当前访问的草稿，其他窗口已改动时不允许用旧草稿提交 | 6 | 10 | 4 | [dashboard-editor.spec.ts:91](../tests/dashboard-editor.spec.ts#L91) |
| 通过 | 服务质量、渠道和时段筛选直达参与统计的业务记录，回退保留图表选择 | 9 | 18 | 4 | [dashboard-links.spec.ts:113](../tests/dashboard-links.spec.ts#L113) |
| 通过 | 大盘按智能体过滤后下钻意图，重复原话精确定位，返回保留归因、搜索和原筛选 | 11 | 27 | 4 | [dashboard-links.spec.ts:40](../tests/dashboard-links.spec.ts#L40) |
| 通过 | 空沙盒下钻不回退到无关客户或任务，清除大盘条件后才显示工作区记录 | 11 | 20 | 5 | [dashboard-links.spec.ts:78](../tests/dashboard-links.spec.ts#L78) |
| 通过 | 工作台模型建议先预览，保存后按真实记录展示 Token，管理大盘和会话样本分别统计 | 9 | 12 | 7 | [dashboard.spec.ts:108](../tests/dashboard.spec.ts#L108) |
| 通过 | 普通登录显示监控大盘，助手本地预览、微调、保存、刷新和跨标签冲突 | 12 | 19 | 5 | [dashboard.spec.ts:6](../tests/dashboard.spec.ts#L6) |
| 通过 | 运营大盘不提供预算或发布管理卡片，支持从模型页通过助手切换至个人大盘 | 10 | 10 | 6 | [dashboard.spec.ts:62](../tests/dashboard.spec.ts#L62) |
| 通过 | 运营和标注统计沿用预设时段，窄屏可切换 | 3 | 6 | 5 | [date-fields.spec.ts:143](../tests/date-fields.spec.ts#L143) |
| 通过 | 桌面日历可翻月、从闰日用方向键跨月并确认，取消时还原触发按钮焦点 | 10 | 11 | 3 | [date-fields.spec.ts:158](../tests/date-fields.spec.ts#L158) |
| 通过 | 日历两端互相约束，允许同日、单侧清空并选择本地今天 | 13 | 10 | 3 | [date-fields.spec.ts:189](../tests/date-fields.spec.ts#L189) |
| 通过 | 320 × 568 窄屏桌面日历完整显示六周，弹层跟随明暗主题 | 12 | 18 | 3 | [date-fields.spec.ts:223](../tests/date-fields.spec.ts#L223) |
| 通过 | 英文日历支持快捷键翻年和点击外部关闭，不改写输入值 | 8 | 4 | 3 | [date-fields.spec.ts:258](../tests/date-fields.spec.ts#L258) |
| 通过 | 触屏 › 沿用原生日期输入，不叠加第二个日历按钮 | 2 | 3 | 3 | [date-fields.spec.ts:278](../tests/date-fields.spec.ts#L278) |
| 通过 | 自定义日期按本地日历天筛选轮次与实验，支持单边、纠错、清除和返回 | 17 | 25 | 4 | [date-fields.spec.ts:41](../tests/date-fields.spec.ts#L41) |
| 通过 | 320 像素下四套皮肤的明暗日期控件可操作，切至英文保持日期、样式和键盘焦点 | 58 | 30 | 4 | [date-fields.spec.ts:98](../tests/date-fields.spec.ts#L98) |
| 通过 | 已收到服务端回执且任务仍在执行时延长等待，不自动重放或中断 | 2 | 4 | 5 | [delivery-resilience.spec.ts:123](../tests/delivery-resilience.spec.ts#L123) |
| 通过 | 工作台与语音文字输入遇到挂起请求时释放发送锁，原稿、回执保留到手动重试 | 7 | 6 | 3 | [delivery-resilience.spec.ts:40](../tests/delivery-resilience.spec.ts#L40) |
| 通过 | 访客和坐席双方在响应挂起后都能手动重试，已落库的消息只出现一次 | 13 | 7 | 12 | [delivery-resilience.spec.ts:77](../tests/delivery-resilience.spec.ts#L77) |
| 通过 | 坐席发送中切换客户再返回，发送锁不会丢失，失败后可原样重试 | 23 | 27 | 12 | [desk-continuity.spec.ts:121](../tests/desk-continuity.spec.ts#L121) |
| 通过 | 坐席暂停操作晚返回时不会把正在接待的另一位客户切走 | 16 | 14 | 13 | [desk-continuity.spec.ts:165](../tests/desk-continuity.spec.ts#L165) |
| 通过 | 服务端已收消息但响应丢失，双方重试仅落一条，主动再发同文仍算新消息 | 21 | 17 | 12 | [desk-continuity.spec.ts:192](../tests/desk-continuity.spec.ts#L192) |
| 通过 | 访客首次建会话响应丢失后重试沿用原请求，发新消息不重复建单 | 10 | 8 | 10 | [desk-continuity.spec.ts:226](../tests/desk-continuity.spec.ts#L226) |
| 通过 | 访客发送等待中可切换咨询，旧响应不能清空新输入，暂停并恢复后仍可发送 | 23 | 19 | 13 | [desk-continuity.spec.ts:246](../tests/desk-continuity.spec.ts#L246) |
| 通过 | 访客消息已送达但确认丢失，坐席结束会话后重试不会跨会话重复发送 | 14 | 11 | 12 | [desk-continuity.spec.ts:287](../tests/desk-continuity.spec.ts#L287) |
| 通过 | 按键搜索不会抢焦点，手机坐席来回切换后附件与多行草稿按客户隔离 | 23 | 22 | 12 | [desk-continuity.spec.ts:308](../tests/desk-continuity.spec.ts#L308) |
| 通过 | 访客转人工待确认时阻止重复开单，回到历史会话后恢复对应草稿和附件 | 20 | 18 | 10 | [desk-continuity.spec.ts:82](../tests/desk-continuity.spec.ts#L82) |
| 通过 | 窄屏坐席可从分配的挑战直链切回会话，在英文界面按最长等待接待 | 7 | 12 | 5 | [desk-monitor.spec.ts:110](../tests/desk-monitor.spec.ts#L110) |
| 通过 | 坐席概览只统计非沙盒会话，连续留言按首条等待排序，阅读不清零，回复与新消息实时更新 | 9 | 20 | 5 | [desk-monitor.spec.ts:35](../tests/desk-monitor.spec.ts#L35) |
| 通过 | 同一浏览器的访客与坐席独立登录，接管后可双向回复并暂停、恢复、结束 | 18 | 10 | 16 | [desk.spec.ts:5](../tests/desk.spec.ts#L5) |
| 通过 | 用用户管理搜索直达企业目录，专属地址与只读验证，停用后旧令牌不可重用 | 9 | 11 | 8 | [directory-setup.spec.ts:3](../tests/directory-setup.spec.ts#L3) |
| 通过 | 明确漏掉中间一项才建议该意图，保存携带扫描版本，并发更正标注后保留草稿且不写规则 | 4 | 6 | 5 | [discovery-corrections.spec.ts:140](../tests/discovery-corrections.spec.ts#L140) |
| 通过 | 旧报告只供查看，重扫后可新建停用草稿；英文窄屏仅显示当前标注与真实差异 | 9 | 10 | 6 | [discovery-corrections.spec.ts:170](../tests/discovery-corrections.spec.ts#L170) |
| 通过 | 标注是实际序列的前缀时提示多识别，错序重扫不沿用同名意图或旧选择，人工归类不改规则 | 11 | 21 | 8 | [discovery-corrections.spec.ts:72](../tests/discovery-corrections.spec.ts#L72) |
| 通过 | 重扫后的归类档案可从规则反查、比对原轮、回放当前路由并保留筛选 | 33 | 32 | 8 | [discovery-library.spec.ts:5](../tests/discovery-library.spec.ts#L5) |
| 通过 | 首次加载英语包断网可恢复中文，已有中文页面切换失败会保留草稿 | 6 | 5 | 3 | [english-entry.spec.ts:44](../tests/english-entry.spec.ts#L44) |
| 通过 | 窄屏英语包延迟时保留中文界面与客户草稿，撤回切换不会被迟到的英语包改回 | 7 | 8 | 3 | [english-entry.spec.ts:5](../tests/english-entry.spec.ts#L5) |
| 通过 | 客户偏好英语时刷新不显示中文登录、加载提示或咨询编辑器 | 4 | 1 | 3 | [english-entry.spec.ts:63](../tests/english-entry.spec.ts#L63) |
| 通过 | 管理员在独立租户启用对外服务，四类调用示例可用，密钥只显示一次、更换和关闭立即生效 | 20 | 16 | 5 | [entry-setup.spec.ts:5](../tests/entry-setup.spec.ts#L5) |
| 通过 | 窄屏用键盘区分同名实体，只列当前样本生效的别名，退出后回到原徽标 | 12 | 29 | 10 | [evidence-alias-ui.spec.ts:129](../tests/evidence-alias-ui.spec.ts#L129) |
| 通过 | 英文窄屏实体筛选的类型和短编号可区分，可按完整编号与短编号检索，别名不跨侧 | 16 | 19 | 10 | [evidence-alias-ui.spec.ts:174](../tests/evidence-alias-ui.spec.ts#L174) |
| 通过 | 从产品徽标复核一个别名后另一个仍生效，重开仅列剩余映射，不影响同名概念或对侧 | 8 | 14 | 11 | [evidence-alias-ui.spec.ts:222](../tests/evidence-alias-ui.spec.ts#L222) |
| 通过 | 打开前两个别名均被撤销，禁止改写同名实体，退出后焦点回到当前侧的复核入口 | 4 | 13 | 9 | [evidence-alias-ui.spec.ts:261](../tests/evidence-alias-ui.spec.ts#L261) |
| 通过 | 触控设备的原生选择器 › 仅一个别名时，禁用的原生下拉外仍可直接读取完整标签 | 7 | 9 | 10 | [evidence-alias-ui.spec.ts:290](../tests/evidence-alias-ui.spec.ts#L290) |
| 通过 | 双轨录音导入拒绝坏文件，重新选取声道并测量，刷新和重复上传不增加样本 | 15 | 13 | 7 | [evidence-audio.spec.ts:6](../tests/evidence-audio.spec.ts#L6) |
| 通过 | 按质检结果与检索范围连续复核，同一样本先处理全部待审标签，再按 A、B 顺序前进 | 14 | 31 | 11 | [evidence-case-queue.spec.ts:149](../tests/evidence-case-queue.spec.ts#L149) |
| 通过 | 状态与实体必须在同一侧满足，区分增量与过期例外，按范围只沿用一个增量标签 | 21 | 28 | 11 | [evidence-case-queue.spec.ts:225](../tests/evidence-case-queue.spec.ts#L225) |
| 通过 | 跳过仅跳当前侧，另一人变更规则后过期提交不前进，重读和退出不改其余待审样本 | 11 | 13 | 10 | [evidence-case-queue.spec.ts:277](../tests/evidence-case-queue.spec.ts#L277) |
| 通过 | 320px 英文按基准侧跳过多标签样本，退出后保留多项筛选且不提交 | 12 | 13 | 10 | [evidence-case-queue.spec.ts:308](../tests/evidence-case-queue.spec.ts#L308) |
| 通过 | 仅基准批次不提供选侧，真实写入应答前不可跳过或退出，随后退出仅保留本次处置 | 10 | 9 | 10 | [evidence-case-queue.spec.ts:335](../tests/evidence-case-queue.spec.ts#L335) |
| 通过 | 代理丢失回执后停留当前样本，重读显示原标签状态，不把下一标签当作重试提交 | 11 | 10 | 10 | [evidence-case-queue.spec.ts:383](../tests/evidence-case-queue.spec.ts#L383) |
| 通过 | 队列开始后其他人处置了下一样本，重新检查状态并停止，不把已忽略标签带入表单 | 9 | 8 | 10 | [evidence-case-queue.spec.ts:414](../tests/evidence-case-queue.spec.ts#L414) |
| 通过 | 紧凑索引损坏时不猜测待审数量，只读重试恢复真实分布 · 样本数错误 | 9 | 13 | 8 | [evidence-case-queue.spec.ts:449](../tests/evidence-case-queue.spec.ts#L449) |
| 通过 | 紧凑索引损坏时不猜测待审数量，只读重试恢复真实分布 · 缺少计数 | 9 | 13 | 8 | [evidence-case-queue.spec.ts:449](../tests/evidence-case-queue.spec.ts#L449) |
| 通过 | 退出后整批刷新失败保留本地进度，索引重试在途不能用旧数据启动复核 | 15 | 17 | 11 | [evidence-case-queue.spec.ts:492](../tests/evidence-case-queue.spec.ts#L492) |
| 通过 | 交换批次后紧凑引用按新侧别定位，旧索引仍返回样本 ID 和完整计数 | 13 | 14 | 11 | [evidence-case-queue.spec.ts:573](../tests/evidence-case-queue.spec.ts#L573) |
| 通过 | 同批次追加后保留队列的 A/B 顺序与全部筛选，刷新不自动重启，手动复核定位新版 B 样本 | 14 | 18 | 10 | [evidence-case-queue.spec.ts:640](../tests/evidence-case-queue.spec.ts#L640) |
| 通过 | 同名批次重建后不进入替代批次，也不能跳过失效一侧并沿用旧配对复核 | 8 | 11 | 8 | [evidence-case-queue.spec.ts:717](../tests/evidence-case-queue.spec.ts#L717) |
| 通过 | 已发布门槛内原位复核两侧，保留规则、搜索、退步筛选及展开滚动，实体变化不改变完整批次门槛 | 18 | 37 | 11 | [evidence-case-review.spec.ts:108](../tests/evidence-case-review.spec.ts#L108) |
| 通过 | 英文窄屏从未发布草稿打开第三层复核，逐层 Escape 保留草稿与展开状态 | 13 | 7 | 9 | [evidence-case-review.spec.ts:216](../tests/evidence-case-review.spec.ts#L216) |
| 通过 | 同标签并发复核拦截过期提交，重新读取保留原标签，批次变化后拒绝覆盖 | 14 | 9 | 10 | [evidence-case-review.spec.ts:248](../tests/evidence-case-review.spec.ts#L248) |
| 通过 | 样本详情首次断网可重试，等待中关闭改审另一侧，旧响应不污染新弹窗 | 11 | 10 | 11 | [evidence-case-review.spec.ts:289](../tests/evidence-case-review.spec.ts#L289) |
| 通过 | 单样本沿用已写入但回执丢失时重新读取核实，返回后刷新徽标，不重放写入 · 代理返回 502 | 10 | 6 | 10 | [evidence-case-review.spec.ts:340](../tests/evidence-case-review.spec.ts#L340) |
| 通过 | 单样本沿用已写入但回执丢失时重新读取核实，返回后刷新徽标，不重放写入 · 断线 | 10 | 6 | 10 | [evidence-case-review.spec.ts:340](../tests/evidence-case-review.spec.ts#L340) |
| 通过 | 当前标签工作区和规则对比同步，实体索引刷新断网仍能重试，不重复提交 | 14 | 16 | 11 | [evidence-case-review.spec.ts:376](../tests/evidence-case-review.spec.ts#L376) |
| 通过 | 数据变化可在对比中显式刷新同一对批次，保留草稿、搜索和选择的规则，旧结论不混入 | 14 | 7 | 9 | [evidence-case-review.spec.ts:432](../tests/evidence-case-review.spec.ts#L432) |
| 通过 | 候选实体选中后被删除，提交返回 409，重新读取剔除失效候选并可改选 | 11 | 7 | 11 | [evidence-case-review.spec.ts:464](../tests/evidence-case-review.spec.ts#L464) |
| 通过 | 历史版与草稿按自己的规则预览，旧记录和整条回复结论不跨版本或批次修订 | 14 | 11 | 7 | [evidence-cases.spec.ts:135](../tests/evidence-cases.spec.ts#L135) |
| 通过 | 发布规则可查全部样本、双侧差异和质检依据，聚合门槛排除标注冲突 | 10 | 26 | 7 | [evidence-cases.spec.ts:86](../tests/evidence-cases.spec.ts#L86) |
| 通过 | 改版核查仅命中当前文档的实际回复，版本和检查项切换后只记录筛选结果 | 31 | 58 | 14 | [evidence-doc-checks.spec.ts:152](../tests/evidence-doc-checks.spec.ts#L152) |
| 通过 | 核查期间文档再次改版，即使改回原文也必须拒绝过期质检，刷新前不能重提 | 7 | 9 | 11 | [evidence-doc-checks.spec.ts:292](../tests/evidence-doc-checks.spec.ts#L292) |
| 通过 | 改版核查按页保存，重读后只复检未记录的适用回复，不把检索内容写入地址或存储 | 16 | 17 | 13 | [evidence-doc-checks.spec.ts:321](../tests/evidence-doc-checks.spec.ts#L321) |
| 通过 | 预览发现文档过期就停用记录，刷新后读取新版本和原有待复核样本 | 9 | 11 | 12 | [evidence-doc-checks.spec.ts:361](../tests/evidence-doc-checks.spec.ts#L361) |
| 通过 | 英文深色窄屏可用键盘对照上一版，核查结果不横向溢出 | 13 | 8 | 11 | [evidence-doc-checks.spec.ts:380](../tests/evidence-doc-checks.spec.ts#L380) |
| 通过 | 从文档反查改版标签，核对租户草稿后先更新默认，再单独复核例外，返回星图恢复有效命中 | 15 | 30 | 13 | [evidence-doc-ui.spec.ts:104](../tests/evidence-doc-ui.spec.ts#L104) |
| 通过 | 文档预览和提交分别核对版本，回改原标题及正文也不能沿用已选旧版本 | 9 | 12 | 11 | [evidence-doc-ui.spec.ts:161](../tests/evidence-doc-ui.spec.ts#L161) |
| 通过 | 已被同事复核的改版入口不回退到其他标签，只有主动清空才展开 | 6 | 12 | 10 | [evidence-doc-ui.spec.ts:187](../tests/evidence-doc-ui.spec.ts#L187) |
| 通过 | 已确认的样本可只读查看对应文档，折叠后延迟响应不能在其他标签下显示正文 | 11 | 8 | 12 | [evidence-doc-ui.spec.ts:202](../tests/evidence-doc-ui.spec.ts#L202) |
| 通过 | 文档删除后同名重建不能接管旧的待复核入口 | 4 | 11 | 10 | [evidence-doc-ui.spec.ts:252](../tests/evidence-doc-ui.spec.ts#L252) |
| 通过 | 未配置本地规则仍可核查原回复和打开配置，关闭后保留待复核标签 | 7 | 14 | 11 | [evidence-doc-ui.spec.ts:268](../tests/evidence-doc-ui.spec.ts#L268) |
| 通过 | 管理员手动采集授权 GET 生成评测方案，拒绝覆盖草稿，确认才入库，运营不展示采集入口 | 13 | 13 | 9 | [evidence-fetch.spec.ts:8](../tests/evidence-fetch.spec.ts#L8) |
| 通过 | 导入前预告受影响的样本和例外，拦截过期预览，重新确认后定位目标批次的待复核样本 | 9 | 19 | 10 | [evidence-import-review.spec.ts:6](../tests/evidence-import-review.spec.ts#L6) |
| 通过 | 跨系统评测导入支持手动映射、受控 AI 建议、自定义指标、复用方案与冲突阻止 | 38 | 26 | 11 | [evidence-import.spec.ts:7](../tests/evidence-import.spec.ts#L7) |
| 通过 | 移除增量样本例外后不误用批次默认值，旧弹窗拒绝覆盖后续追加 | 12 | 12 | 9 | [evidence-increment.spec.ts:140](../tests/evidence-increment.spec.ts#L140) |
| 通过 | 追加标签仅复核增量，例外不计入批量影响，确认与忽略按原默认值分别生效 | 20 | 24 | 9 | [evidence-increment.spec.ts:73](../tests/evidence-increment.spec.ts#L73) |
| 通过 | 意图标准答案与 AI 打标按指定意图生效，低置信结果可人工复核并回溯 | 44 | 43 | 11 | [evidence-labels.spec.ts:8](../tests/evidence-labels.spec.ts#L8) |
| 通过 | 满批 48000 个标签只复核 B 末项，筛选移出后回到展开行，前后翻页不把 2000 对样本挂到页面 | 17 | 50 | 10 | [evidence-large.spec.ts:135](../tests/evidence-large.spec.ts#L135) |
| 通过 | 满批打开后关闭，交换批次并快速筛选，首次迟到的索引不得污染新报告和复核侧别 | 13 | 15 | 9 | [evidence-large.spec.ts:274](../tests/evidence-large.spec.ts#L274) |
| 通过 | 触屏批次选择器 › 英文深色窄屏完整显示名称、计数与箭头，切换对比后不残留旧名称 | 6 | 20 | 6 | [evidence-long-runs.spec.ts:101](../tests/evidence-long-runs.spec.ts#L101) |
| 通过 | 同前缀长批次在交换和缩放后可辨认，保留原生键盘选项、短名称和空对比 | 6 | 35 | 6 | [evidence-long-runs.spec.ts:61](../tests/evidence-long-runs.spec.ts#L61) |
| 通过 | 外部 CSV 先映射标签再从规则筛出已确认实体，星图反查按样本去重并拦截同名旧批次 | 25 | 25 | 14 | [evidence-ontology-links.spec.ts:7](../tests/evidence-ontology-links.spec.ts#L7) |
| 通过 | 仅真实工作台来源可跳原轮，处置竞态与批次或实体版本变化不得误映射 | 15 | 17 | 8 | [evidence-ontology.spec.ts:116](../tests/evidence-ontology.spec.ts#L116) |
| 通过 | 大批次标签分页、检索与待处理筛选保持真实样本范围 | 10 | 12 | 8 | [evidence-ontology.spec.ts:172](../tests/evidence-ontology.spec.ts#L172) |
| 通过 | 跨批次标签复核须显式确认实体，同名不同 ID 和别名同 ID 按配对受控对照 | 28 | 26 | 8 | [evidence-ontology.spec.ts:39](../tests/evidence-ontology.spec.ts#L39) |
| 通过 | 单样本例外失效不会误继承批次，实体筛选只认有效处置，窄屏英文可重新绑定 | 17 | 15 | 9 | [evidence-override.spec.ts:163](../tests/evidence-override.spec.ts#L163) |
| 通过 | 同一标签并发处置更新共享版本，拒绝旧弹窗覆盖其他样本 | 4 | 7 | 8 | [evidence-override.spec.ts:203](../tests/evidence-override.spec.ts#L203) |
| 通过 | 无需连续展开即可从另一侧原话定位末条，改绑后例外只显示该样本，规则筛选同步生效 | 11 | 14 | 10 | [evidence-override.spec.ts:226](../tests/evidence-override.spec.ts#L226) |
| 通过 | 双批次冲突按单样本和标签局部改绑，保留翻页和其他规则，支持忽略、撤销和持久化 | 18 | 29 | 9 | [evidence-override.spec.ts:95](../tests/evidence-override.spec.ts#L95) |
| 通过 | 从 SDK 文件扫描可用指标和缺失标签，编辑后重新扫描，确认才生成实际批次 | 9 | 11 | 8 | [evidence-plan.spec.ts:4](../tests/evidence-plan.spec.ts#L4) |
| 通过 | 连续复核开始后另一人撤销当前侧的实体映射，不允许在失效的实体筛选下继续写入 | 15 | 20 | 11 | [evidence-refresh.spec.ts:128](../tests/evidence-refresh.spec.ts#L128) |
| 通过 | 单样本读取到他人撤销的映射，退出时对比徽标和同侧实体筛选应与读取结果一致 | 13 | 20 | 10 | [evidence-refresh.spec.ts:195](../tests/evidence-refresh.spec.ts#L195) |
| 通过 | 本体样本对照在写入前复核被编辑侧，失去最后关联时保留另一侧并阻止误写 | 13 | 9 | 10 | [evidence-refresh.spec.ts:269](../tests/evidence-refresh.spec.ts#L269) |
| 通过 | 规则对比的单样本复核绑定当前侧原有实体，另一标签版本未变也应阻止过期操作 | 8 | 6 | 10 | [evidence-refresh.spec.ts:301](../tests/evidence-refresh.spec.ts#L301) |
| 通过 | 空库示例仅读、写入密钥只显示一次、撤销和删除批次有确认 | 14 | 7 | 8 | [evidence-report.spec.ts:124](../tests/evidence-report.spec.ts#L124) |
| 通过 | 会话对比进入分层评测，导入的观测可定位到原始轮次 | 6 | 6 | 7 | [evidence-report.spec.ts:152](../tests/evidence-report.spec.ts#L152) |
| 通过 | 图谱覆盖所有评测层，跳转到回复质检，模型评分需授权且能追溯 | 7 | 12 | 9 | [evidence-report.spec.ts:182](../tests/evidence-report.spec.ts#L182) |
| 通过 | 跨批次 AI 仅在确认范围后调用，人工确认才重算，交换后可撤销，移动端可查依据 | 13 | 13 | 8 | [evidence-report.spec.ts:26](../tests/evidence-report.spec.ts#L26) |
| 通过 | 查看轮次期间新增批次，返回时保留默认 A/B、规则筛选和第三页展开行，主动关闭后不再弹出 | 12 | 31 | 8 | [evidence-return.spec.ts:160](../tests/evidence-return.spec.ts#L160) |
| 通过 | 查看轮次期间同名重建 B 批次，原规则和外部样本编号相同也不展开旧配对 | 11 | 9 | 8 | [evidence-return.spec.ts:184](../tests/evidence-return.spec.ts#L184) |
| 通过 | 规则重读可重试，标签已移出筛选时先提示，再按原样本定位，不写回旧处置 | 12 | 14 | 8 | [evidence-return.spec.ts:195](../tests/evidence-return.spec.ts#L195) |
| 通过 | 窄屏从没有本体标签的指标回到工作台 B 侧，原轮关闭后可继续操作，新规则不可套用旧页码 | 6 | 13 | 6 | [evidence-return.spec.ts:222](../tests/evidence-return.spec.ts#L222) |
| 通过 | 发布冲突可保留草稿并核对新版本，批次更新会阻止旧结果入库 | 13 | 9 | 7 | [evidence-rules.spec.ts:113](../tests/evidence-rules.spec.ts#L113) |
| 通过 | 仅发布回复检查时保留规则和版本，但不误报批次门槛结果 | 22 | 14 | 7 | [evidence-rules.spec.ts:144](../tests/evidence-rules.spec.ts#L144) |
| 通过 | 分层评测规则按配对 P95 判定，快照可对比，恢复旧规则产生新版本 | 36 | 22 | 8 | [evidence-rules.spec.ts:53](../tests/evidence-rules.spec.ts#L53) |
| 通过 | 工作台导入标出沙盒，两个方向的批次混用均被阻止，改名可独立导入并回看 | 18 | 16 | 7 | [evidence-sandbox.spec.ts:4](../tests/evidence-sandbox.spec.ts#L4) |
| 通过 | 星图按实体进入单批规则，索引延迟、失败及重试均不暴露未筛选样本 | 9 | 21 | 11 | [evidence-star-ui.spec.ts:143](../tests/evidence-star-ui.spec.ts#L143) |
| 通过 | 星图手动增加对比批次并交换 A/B 时按相同实体 ID 保留样本对照与规则筛选，回退回到原实体 | 19 | 50 | 11 | [evidence-star-ui.spec.ts:202](../tests/evidence-star-ui.spec.ts#L202) |
| 通过 | 入口打开后撤销全部关联，旧链接的规则对比保持零命中，手动清除才显示其他样本 | 8 | 18 | 11 | [evidence-star-ui.spec.ts:248](../tests/evidence-star-ui.spec.ts#L248) |
| 通过 | 星图反序选两批，返回仍定位原基准，阻止按旧链接误入同名重建的 B 批次 | 16 | 36 | 11 | [evidence-star-ui.spec.ts:288](../tests/evidence-star-ui.spec.ts#L288) |
| 通过 | 星图进入历史规则与草稿时只比较命中实体，结论按对应版本计算，关闭保留草稿 | 15 | 24 | 11 | [evidence-star-ui.spec.ts:369](../tests/evidence-star-ui.spec.ts#L369) |
| 通过 | 返回星图后不会沿用同名重建的基准，刷新失败与重试不会沿用旧的双批入口 | 9 | 12 | 10 | [evidence-star-ui.spec.ts:411](../tests/evidence-star-ui.spec.ts#L411) |
| 通过 | 第二页标签回跳时索引暂不可用，只读重试后再展开原样本 | 6 | 11 | 7 | [evidence-tag-return.spec.ts:107](../tests/evidence-tag-return.spec.ts#L107) |
| 通过 | 窄屏样本对照只定位工作台来源的 B 侧，保留搜索并读取别处更新的处置 | 7 | 10 | 7 | [evidence-tag-return.spec.ts:129](../tests/evidence-tag-return.spec.ts#L129) |
| 通过 | 待处理标签在查看原轮时被他人忽略，返回后不会静默切到另一组编辑 | 6 | 8 | 7 | [evidence-tag-return.spec.ts:149](../tests/evidence-tag-return.spec.ts#L149) |
| 通过 | 本体标签回跳核对双侧身份与最新修订 · 手工改配 | 6 | 6 | 7 | [evidence-tag-return.spec.ts:164](../tests/evidence-tag-return.spec.ts#L164) |
| 通过 | 本体标签回跳核对双侧身份与最新修订 · 批次补录 | 6 | 6 | 7 | [evidence-tag-return.spec.ts:164](../tests/evidence-tag-return.spec.ts#L164) |
| 通过 | 本体标签从首屏外的工作台样本查看原轮，有更新批次时仍还原原顺序、筛选和原按钮 | 4 | 12 | 7 | [evidence-tag-return.spec.ts:85](../tests/evidence-tag-return.spec.ts#L85) |
| 通过 | 追加同名标签时只归因本次补录的位置，否值不作空值处理 | 11 | 7 | 9 | [evidence-trace.spec.ts:160](../tests/evidence-trace.spec.ts#L160) |
| 通过 | 切换标签使旧复核依据失效，网络故障可重试，已变化的复核版本不展示旧轨迹 | 12 | 7 | 8 | [evidence-trace.spec.ts:181](../tests/evidence-trace.spec.ts#L181) |
| 通过 | 沿用默认值仅确认当前样本和标签，无例外，分别记录采用映射和忽略并跟随后续批次调整 | 26 | 19 | 9 | [evidence-trace.spec.ts:226](../tests/evidence-trace.spec.ts#L226) |
| 通过 | 复核依据按需读取当前侧补录值、字段来源与复核人，不混入同名样本或其他例外 | 23 | 20 | 9 | [evidence-trace.spec.ts:93](../tests/evidence-trace.spec.ts#L93) |
| 通过 | 超过 20 份后仍可带入旧参数、定位复测记录，草稿未保存不执行 | 8 | 10 | 9 | [experiment-loop.spec.ts:173](../tests/experiment-loop.spec.ts#L173) |
| 通过 | 实验命名、历史直链和跨实验对比，排除增删改的样本，重评保留原报告 | 14 | 14 | 6 | [experiment-loop.spec.ts:34](../tests/experiment-loop.spec.ts#L34) |
| 通过 | 自动质检只读预演、保存与运行，待标注排除，人工标注后复测并定位原轮 | 27 | 18 | 11 | [experiment-loop.spec.ts:92](../tests/experiment-loop.spec.ts#L92) |
| 通过 | 空列表可配置沙箱探索，英文暗色窄屏无横向溢出，运营账号看不到入口 | 6 | 7 | 4 | [exploration.spec.ts:146](../tests/exploration.spec.ts#L146) |
| 通过 | 审批沙箱仅自动探索新任务，可手动重试旧任务，人工决定前保持业务数据不变 | 18 | 27 | 9 | [exploration.spec.ts:8](../tests/exploration.spec.ts#L8) |
| 通过 | 已有流程保存时离开并返回，迟到的回执更新基线但不会丢失后续可撤销的编辑 | 14 | 11 | 4 | [flow-save.spec.ts:122](../tests/flow-save.spec.ts#L122) |
| 通过 | 新流程保存期间的修改会保留到回退和再次保存，刷新后展示新版 | 12 | 12 | 4 | [flow-save.spec.ts:51](../tests/flow-save.spec.ts#L51) |
| 通过 | 保存响应迟到不会把已切换的新流程改回旧流程 | 10 | 5 | 3 | [flow-save.spec.ts:97](../tests/flow-save.spec.ts#L97) |
| 通过 | 三处下拉框支持聚焦、实际展开、键盘选择与退出，小屏不越界 | 22 | 54 | 8 | [graph-style.spec.ts:203](../tests/graph-style.spec.ts#L203) |
| 通过 | 触屏手机 › 保留平台原生选择器，星图可缩放且不遮盖范围标签 | 3 | 4 | 5 | [graph-style.spec.ts:247](../tests/graph-style.spec.ts#L247) |
| 通过 | 四种皮肤与明暗切换同步更新星图、流程图和评测链路的底色、缩放与激活态 | 26 | 209 | 8 | [graph-style.spec.ts:67](../tests/graph-style.spec.ts#L67) |
| 通过 | 智能体保存回执晚于浏览器后退时保留知识库页面与输入 | 3 | 4 | 4 | [history-continuity.spec.ts:40](../tests/history-continuity.spec.ts#L40) |
| 通过 | 关闭已提交的意图后，同页新建草稿不受旧回执影响 | 7 | 2 | 3 | [history-continuity.spec.ts:61](../tests/history-continuity.spec.ts#L61) |
| 通过 | 访客新咨询、后退和前进仅恢复本人的草稿、附件与阅读位置 | 14 | 17 | 7 | [history-continuity.spec.ts:83](../tests/history-continuity.spec.ts#L83) |
| 通过 | 只含 invoice 的分组不预填宽泛词，补充到已有规则须先输入具体表达 | 9 | 12 | 5 | [intent-discovery.spec.ts:166](../tests/intent-discovery.spec.ts#L166) |
| 通过 | 清空归类后保存失败或取消不回填，重试成功只在来源窗口选中新规则 | 14 | 9 | 6 | [intent-discovery.spec.ts:196](../tests/intent-discovery.spec.ts#L196) |
| 通过 | 调整归类门槛、关闭定时后仍可手动扫描，双窗口旧设置不可覆盖，窄屏与英文界面可用 | 17 | 11 | 6 | [intent-discovery.spec.ts:235](../tests/intent-discovery.spec.ts#L235) |
| 通过 | 高频意图发现可核对原轮、生成停用草稿、关联意图、忽略与恢复，人工确认前不改规则 | 21 | 25 | 7 | [intent-discovery.spec.ts:29](../tests/intent-discovery.spec.ts#L29) |
| 通过 | 发现草稿核对同一规则和其他已启用规则的宽泛词，提醒随编辑变化且不阻断保存 | 16 | 15 | 6 | [intent-discovery.spec.ts:96](../tests/intent-discovery.spec.ts#L96) |
| 通过 | 运营手机英文端同级预览按优先级和命中长度排序，可整体提交且不溢出 | 13 | 4 | 6 | [intent-priority.spec.ts:103](../tests/intent-priority.spec.ts#L103) |
| 通过 | 异地更新时保留未保存的优先级，须确认放弃后才能重新载入 | 6 | 6 | 3 | [intent-priority.spec.ts:154](../tests/intent-priority.spec.ts#L154) |
| 通过 | 编辑父意图并批量设置三级优先级，预览不改线上配置，保存后刷新可复核 | 22 | 19 | 6 | [intent-priority.spec.ts:32](../tests/intent-priority.spec.ts#L32) |
| 通过 | 在小屏添加完整预期顺序，试跑能区分后续漏项和顺序正确 | 10 | 5 | 4 | [intent-sequence.spec.ts:2](../tests/intent-sequence.spec.ts#L2) |
| 通过 | 三个标签同时确认批准同一订单，仅执行一次，其他标签禁用过期确认 | 9 | 18 | 11 | [interaction-concurrency.spec.ts:125](../tests/interaction-concurrency.spec.ts#L125) |
| 通过 | 批准与取消均已确认，先送达的取消阻止迟到的批准，订单和回执一致 | 7 | 12 | 11 | [interaction-concurrency.spec.ts:148](../tests/interaction-concurrency.spec.ts#L148) |
| 通过 | 长会话翻页期间访客追问不挤走正在看的消息，坐席发送后恢复跟随 | 14 | 18 | 12 | [interaction-concurrency.spec.ts:180](../tests/interaction-concurrency.spec.ts#L180) |
| 通过 | 两名坐席同时发相同文案，客户和两端各见两条，审计能区分发送人且指向同一轮 | 14 | 14 | 12 | [interaction-concurrency.spec.ts:228](../tests/interaction-concurrency.spec.ts#L228) |
| 通过 | 两客连发期间同事恢复 AI，在途人工回复被拒，错误和草稿按客户隔离，重新接管后可重发 | 35 | 36 | 14 | [interaction-concurrency.spec.ts:266](../tests/interaction-concurrency.spec.ts#L266) |
| 通过 | 另一页改为全部审批后，旧超时草稿不能覆盖审批，重置再改可正常发布 | 7 | 3 | 4 | [interaction-config-revision.spec.ts:21](../tests/interaction-config-revision.spec.ts#L21) |
| 通过 | 智能体旧简介草稿不能覆盖另一页撤销的能力授权 | 12 | 4 | 4 | [interaction-config-revision.spec.ts:40](../tests/interaction-config-revision.spec.ts#L40) |
| 通过 | 智能体旧简介草稿不能覆盖已发布的提示词 | 11 | 3 | 7 | [interaction-config-revision.spec.ts:40](../tests/interaction-config-revision.spec.ts#L40) |
| 通过 | 筛选会话但地址没有会话编号，侧栏 APM 仍定位正在阅读的客户 | 3 | 3 | 3 | [interaction-config-revision.spec.ts:82](../tests/interaction-config-revision.spec.ts#L82) |
| 通过 | 访客先收到自己的消息再收到 HTTP 回执，只跟随一次，不打断再次翻阅 | 7 | 5 | 10 | [interaction-history-recovery.spec.ts:128](../tests/interaction-history-recovery.spec.ts#L128) |
| 通过 | 坐席先收到自己的消息再收到 HTTP 回执，只跟随一次，不打断再次翻阅 | 7 | 5 | 10 | [interaction-history-recovery.spec.ts:128](../tests/interaction-history-recovery.spec.ts#L128) |
| 通过 | 手机坐席离线打开已有未读会话，恢复后无新消息也能同步已读并清除错误 | 8 | 8 | 10 | [interaction-history-recovery.spec.ts:170](../tests/interaction-history-recovery.spec.ts#L170) |
| 通过 | 手机坐席翻到更早消息后返回列表，期间收到消息，再次打开仍定位原记录 | 13 | 9 | 12 | [interaction-history-recovery.spec.ts:186](../tests/interaction-history-recovery.spec.ts#L186) |
| 通过 | 访客翻看历史时离线发送失败，恢复后补齐对方消息但不跳到底部，主动重试后跟随最新 | 10 | 12 | 12 | [interaction-history-recovery.spec.ts:93](../tests/interaction-history-recovery.spec.ts#L93) |
| 通过 | 坐席翻看历史时离线发送失败，恢复后补齐对方消息但不跳到底部，主动重试后跟随最新 | 10 | 12 | 12 | [interaction-history-recovery.spec.ts:93](../tests/interaction-history-recovery.spec.ts#L93) |
| 通过 | 知识流程末步调用连接器，评估和沙盒只用模拟值，访客不会收到已暂停的话术或工具回退值 | 25 | 14 | 11 | [interaction-knowledge.spec.ts:123](../tests/interaction-knowledge.spec.ts#L123) |
| 通过 | 别名同时命中生效和暂停条款，沙盒与访客一样不能拿旧话术冒充新来源 | 12 | 9 | 12 | [interaction-knowledge.spec.ts:84](../tests/interaction-knowledge.spec.ts#L84) |
| 通过 | 同租户双页并行沙盒评估，成功和失败结果、模型回复与正式记录互不覆盖 | 14 | 8 | 4 | [interaction-sandbox-isolation.spec.ts:111](../tests/interaction-sandbox-isolation.spec.ts#L111) |
| 通过 | 同一智能体实际请求等待期间，沙盒可独立完成工具和模型回复，回执按会话隔离 | 17 | 5 | 5 | [interaction-sandbox-isolation.spec.ts:177](../tests/interaction-sandbox-isolation.spec.ts#L177) |
| 通过 | 共享连接器双页试调，真实草稿进行时锁定操作，另一页切出沙盒只发送自己的相对路径 | 16 | 14 | 4 | [interaction-sandbox-isolation.spec.ts:225](../tests/interaction-sandbox-isolation.spec.ts#L225) |
| 通过 | 关闭进行中的试调页面只中止对应请求，另一个页面仍能使用原配置完成调用 | 7 | 5 | 4 | [interaction-sandbox-isolation.spec.ts:264](../tests/interaction-sandbox-isolation.spec.ts#L264) |
| 通过 | 声学与语义共用一个草稿，另一窗口改动后不能拿旧回放覆盖新门限 | 2 | 3 | 3 | [interruption-policy.spec.ts:48](../tests/interruption-policy.spec.ts#L48) |
| 通过 | 联合打断按标注回放，只把提升且未引入退步的候选填入草稿，确认保存后生效 | 9 | 15 | 4 | [interruption-policy.spec.ts:5](../tests/interruption-policy.spec.ts#L5) |
| 通过 | 标注得分提升仍受独立场景约束，单独开启打断保护后手动草稿也不能漏掉短句停止 | 13 | 26 | 5 | [interruption-policy.spec.ts:66](../tests/interruption-policy.spec.ts#L66) |
| 通过 | 知识引用区别于人工标签，按线上历史版本复核与比较，发布后旧入口失效 | 15 | 20 | 4 | [knowledge-citations.spec.ts:6](../tests/knowledge-citations.spec.ts#L6) |
| 通过 | 同题多档文档切换、保存修订、重新发布后旧差异消失，文档编辑只处理选中版本 | 8 | 9 | 5 | [knowledge-differences.spec.ts:123](../tests/knowledge-differences.spec.ts#L123) |
| 通过 | 英文窄屏下的核查入口、来源、数值和长编号均可读且无横向溢出 | 5 | 2 | 4 | [knowledge-differences.spec.ts:159](../tests/knowledge-differences.spec.ts#L159) |
| 通过 | 可按对照侧的质保别名检索，区分非会员和型号，暂停版仍可复核但隐藏未发布原文 | 4 | 13 | 4 | [knowledge-differences.spec.ts:182](../tests/knowledge-differences.spec.ts#L182) |
| 通过 | 同题数值核查从跨库差异直达本租户引用轮次和旧版 Badcase，回退后仍显示同一对线上版本 | 8 | 25 | 5 | [knowledge-differences.spec.ts:44](../tests/knowledge-differences.spec.ts#L44) |
| 通过 | 英文 320px 窄屏复核筛选和日期设置不溢出 | 5 | 3 | 4 | [knowledge-freshness.spec.ts:125](../tests/knowledge-freshness.spec.ts#L125) |
| 通过 | 保留来源毫秒时间，待复核筛选和降权只看已发布正文 | 13 | 12 | 6 | [knowledge-freshness.spec.ts:43](../tests/knowledge-freshness.spec.ts#L43) |
| 通过 | 复核仅提交未编辑的线上版本指纹，成功后重新计时并保留原始时间 | 5 | 8 | 5 | [knowledge-freshness.spec.ts:93](../tests/knowledge-freshness.spec.ts#L93) |
| 通过 | 打开编辑后并发改稿保留输入且不允许覆盖，撤回后不能从旧结果查看正文 | 6 | 6 | 5 | [knowledge-hit-links.spec.ts:119](../tests/knowledge-hit-links.spec.ts#L119) |
| 通过 | 检索同 ID 的跨库文章，读线上原文、编辑同库草稿后返回，搜索和星图均不混淆草稿 | 14 | 8 | 7 | [knowledge-hit-links.spec.ts:37](../tests/knowledge-hit-links.spec.ts#L37) |
| 通过 | 只读平台命中可查看与反查，改版、删除重建后旧命中无法进入编辑器 | 6 | 10 | 5 | [knowledge-hit-links.spec.ts:85](../tests/knowledge-hit-links.spec.ts#L85) |
| 通过 | 同题跨库只按生效版判断，平台暂停时仍可核对原文，不可代复核，私有草稿不外露 | 6 | 14 | 5 | [knowledge-pause.spec.ts:149](../tests/knowledge-pause.spec.ts#L149) |
| 通过 | 超过八篇按最早到期展示，320px 英文界面可定位暂停文章，旧接口数组仍能显示 | 10 | 12 | 5 | [knowledge-pause.spec.ts:194](../tests/knowledge-pause.spec.ts#L194) |
| 通过 | 到期列表仅看暂停，最后一篇复核后恢复其他到期项，再次到期不自动勾选 | 4 | 12 | 5 | [knowledge-pause.spec.ts:248](../tests/knowledge-pause.spec.ts#L248) |
| 通过 | 检索测试和访客问包邮都遵守免运费条款的暂停，复核后同一问法恢复引用 | 13 | 12 | 11 | [knowledge-pause.spec.ts:281](../tests/knowledge-pause.spec.ts#L281) |
| 通过 | 到期暂停策略按线上版本生效，草稿审核发布后排除，复核恢复且可显式关闭 | 27 | 27 | 8 | [knowledge-pause.spec.ts:69](../tests/knowledge-pause.spec.ts#L69) |
| 通过 | 平台复核后，已接入租户的访客下轮立即采用恢复排序的正文，旧回复不变 | 4 | 2 | 5 | [knowledge-platform-verify.spec.ts:5](../tests/knowledge-platform-verify.spec.ts#L5) |
| 通过 | 租户停留检索页时平台新增命中，重复查询不应永远提示结果过期 | 4 | 4 | 5 | [knowledge-recheck.spec.ts:109](../tests/knowledge-recheck.spec.ts#L109) |
| 通过 | 检索页保持打开，原来没有结果，聚焦刷新后要提示新发布的可用知识 | 2 | 3 | 5 | [knowledge-recheck.spec.ts:132](../tests/knowledge-recheck.spec.ts#L132) |
| 通过 | 核对时平台再次更新，保留结果并提示重查，读取失败只重试库快照 | 6 | 7 | 5 | [knowledge-recheck.spec.ts:157](../tests/knowledge-recheck.spec.ts#L157) |
| 通过 | 停留在检索页跨过复核期限，原排序和鲜度明确标为旧结果 | 2 | 3 | 5 | [knowledge-recheck.spec.ts:196](../tests/knowledge-recheck.spec.ts#L196) |
| 通过 | 搜索同题后编辑首个产品，返回时不把其他产品误当成原对照 | 8 | 11 | 5 | [knowledge-recheck.spec.ts:43](../tests/knowledge-recheck.spec.ts#L43) |
| 通过 | 退回核查页时旧编辑器最后一次输入不会覆盖原页面的访问状态 | 3 | 3 | 4 | [knowledge-recheck.spec.ts:79](../tests/knowledge-recheck.spec.ts#L79) |
| 通过 | 企业批量导入后可逐篇核对和发布，遇到同时编辑时整批保留草稿 | 17 | 9 | 7 | [knowledge-review.spec.ts:5](../tests/knowledge-review.spec.ts#L5) |
| 通过 | 手机英文端管理员可编辑，运营仅可改普通配置，坐席无配置入口和读取权限 | 11 | 14 | 5 | [mission-delivery.spec.ts:184](../tests/mission-delivery.spec.ts#L184) |
| 通过 | 管理员保存未启用的飞书规则，预览、签名保密、明确确认后试发并二次确认删除 | 21 | 18 | 6 | [mission-delivery.spec.ts:70](../tests/mission-delivery.spec.ts#L70) |
| 通过 | 企微质检群仅收到选中的分发和完成卡片，评审从租户链接登录交卷后提醒自动取消 | 11 | 10 | 8 | [mission-dispatch.spec.ts:50](../tests/mission-dispatch.spec.ts#L50) |
| 通过 | 飞书质检群仅收到选中的分发和完成卡片，评审从租户链接登录交卷后提醒自动取消 | 11 | 10 | 8 | [mission-dispatch.spec.ts:50](../tests/mission-dispatch.spec.ts#L50) |
| 通过 | 模型写入失败保留编辑内容和原默认模型，恢复后可以通过页面重试 | 17 | 10 | 5 | [model-commit.spec.ts:7](../tests/model-commit.spec.ts#L7) |
| 通过 | 模型接入 · 真实 Ollama 列表和生成 | 4 | 1 | 5 | [models.spec.ts:110](../tests/models.spec.ts#L110) |
| 通过 | 模型接入 · 预设校验、发现、测试、保存、切换、编辑保留密钥、发送会话和移除 | 20 | 15 | 11 | [models.spec.ts:6](../tests/models.spec.ts#L6) |
| 通过 | 首次事件流握手返回 503 后自动恢复，窄屏可以切页并返回 | 3 | 3 | 3 | [navigation.spec.ts:113](../tests/navigation.spec.ts#L113) |
| 通过 | 返回卡片设计与流程编排恢复未保存内容、选择和撤销记录 | 10 | 5 | 3 | [navigation.spec.ts:132](../tests/navigation.spec.ts#L132) |
| 通过 | 切换界面语言时保留草稿，英文导航和搜索可用，返回后可继续输入 | 11 | 8 | 3 | [navigation.spec.ts:155](../tests/navigation.spec.ts#L155) |
| 通过 | 命令搜索子菜单，切页返回保留打断设置、滚动位置和语音草稿 | 8 | 6 | 3 | [navigation.spec.ts:41](../tests/navigation.spec.ts#L41) |
| 通过 | 页面链接可复制，工作台返回保持访问顺序，直达二级页只回模块首页 | 8 | 10 | 4 | [navigation.spec.ts:5](../tests/navigation.spec.ts#L5) |
| 通过 | 会话切出再返回，保留本次语音对话且不开麦、不重放 | 11 | 12 | 5 | [navigation.spec.ts:71](../tests/navigation.spec.ts#L71) |
| 通过 | 租户知识星图从分类查看原文，搜索定位、维护实体和有向关系，窄屏刷新后可继续操作 | 51 | 34 | 13 | [ontology.spec.ts:5](../tests/ontology.spec.ts#L5) |
| 通过 | 退出后同账号重新登录，浏览器后退不恢复之前的业务搜索内容 | 12 | 5 | 6 | [operations-links.spec.ts:122](../tests/operations-links.spec.ts#L122) |
| 通过 | 从筛选后的任务定位事件，前进后退与刷新保持详情，分享只含公开标识 | 10 | 16 | 3 | [operations-links.spec.ts:15](../tests/operations-links.spec.ts#L15) |
| 通过 | 审批列表状态变更后保留原详情并允许重新定位，不会误选下一任务 | 4 | 5 | 6 | [operations-links.spec.ts:63](../tests/operations-links.spec.ts#L63) |
| 通过 | 不存在的任务、会话和事件链接不会悄悄展示其他记录 | 3 | 6 | 4 | [operations-links.spec.ts:83](../tests/operations-links.spec.ts#L83) |
| 通过 | 事件 ID 和链路 ID 可直接访问，同一页面切换 URL 不会保留过期选项 | 2 | 7 | 3 | [operations-links.spec.ts:98](../tests/operations-links.spec.ts#L98) |
| 通过 | 执行中心拒绝已发货订单的取消请求，关联链路并只读回放 | 8 | 8 | 6 | [operations.spec.ts:4](../tests/operations.spec.ts#L4) |
| 通过 | 测试评估支持新增、试跑、回归失败、编辑修复和删除，且无业务副作用 | 12 | 6 | 7 | [operations.spec.ts:41](../tests/operations.spec.ts#L41) |
| 通过 | 桌面与手机的链路、任务和评估页面保持在可视宽度内 | 0 | 6 | 4 | [operations.spec.ts:77](../tests/operations.spec.ts#L77) |
| 通过 | 通话记录筛选方向后进入未接通呼出，返回保留筛选，手机页面可以挂断 | 8 | 8 | 6 | [phone-flow.spec.ts:123](../tests/phone-flow.spec.ts#L123) |
| 通过 | 电话呼出必须先接通再确认，呼入先受理，拒接未接和退订各自保留 | 26 | 32 | 7 | [phone-flow.spec.ts:22](../tests/phone-flow.spec.ts#L22) |
| 通过 | 从呼出仿真进入阶段策略，修改声学和语义后返回，确认切换策略并支持恢复继承 | 19 | 9 | 8 | [phone-flow.spec.ts:81](../tests/phone-flow.spec.ts#L81) |
| 通过 | 策略管理带入草稿，定位回退用例，拒绝过期报告，再评测应用并保留原策略备份 | 19 | 18 | 6 | [policy-comparison.spec.ts:27](../tests/policy-comparison.spec.ts#L27) |
| 通过 | 320px 策略评测可打开 Badcase 和切换英文，表单、结果与历史均可操作 | 10 | 6 | 5 | [policy-comparison.spec.ts:84](../tests/policy-comparison.spec.ts#L84) |
| 通过 | 切换语音不会自动提交文字附件，返回文字保留草稿，新咨询不继承附件 | 6 | 6 | 4 | [portal-attachments.spec.ts:123](../tests/portal-attachments.spec.ts#L123) |
| 通过 | 访客与接管坐席可双向发送图片和文本，失败后保留草稿，支持预览、移除、受保护下载 | 26 | 21 | 13 | [portal-attachments.spec.ts:41](../tests/portal-attachments.spec.ts#L41) |
| 通过 | 同题偏好从只读示例、双批复核到训练、验证、发布和停用建议 | 20 | 18 | 10 | [preference.spec.ts:4](../tests/preference.spec.ts#L4) |
| 通过 | 四套皮肤的明暗配色对比度和窄屏交互 | 13 | 2 | 4 | [preferences.spec.ts:104](../tests/preferences.spec.ts#L104) |
| 通过 | 登录前偏好按租户继承一次，客户偏好不影响员工和登录页 | 10 | 11 | 6 | [preferences.spec.ts:156](../tests/preferences.spec.ts#L156) |
| 通过 | 客服喵可跟随主题或独立换色，头像、耳麦、虚拟形象与标签页同步 | 9 | 25 | 4 | [preferences.spec.ts:41](../tests/preferences.spec.ts#L41) |
| 通过 | 旧主题沿用，系统变化、快捷开关与跨标签页切换保持一致 | 8 | 14 | 4 | [preferences.spec.ts:7](../tests/preferences.spec.ts#L7) |
| 通过 | 并发修改不覆盖本地编辑，核对版本后可继续保存 | 5 | 3 | 6 | [prompt-studio.spec.ts:127](../tests/prompt-studio.spec.ts#L127) |
| 通过 | 模型对比由用户明确发起，向本地兼容接口分别提交线上与草稿系统提示词 | 7 | 8 | 5 | [prompt-studio.spec.ts:151](../tests/prompt-studio.spec.ts#L151) |
| 通过 | 等待承接超过两秒才展示个性化话术，正式回复后消失且不写入消息记录 | 2 | 5 | 5 | [prompt-studio.spec.ts:245](../tests/prompt-studio.spec.ts#L245) |
| 通过 | 话术校验、变量插入、离线对比、草稿、发布与历史恢复 | 25 | 25 | 7 | [prompt-studio.spec.ts:32](../tests/prompt-studio.spec.ts#L32) |
| 通过 | 能力中心快速接入 · 测试草稿后可仅保存，也可将手填模型启用为默认 | 27 | 21 | 6 | [quick-model.spec.ts:7](../tests/quick-model.spec.ts#L7) |
| 通过 | 百炼语音识别 · 地域校验、测试、保留密钥和语音台导入录音 | 18 | 20 | 9 | [qwen-asr.spec.ts:8](../tests/qwen-asr.spec.ts#L8) |
| 通过 | 移动端沙盒故障重试，修改使试跑结果失效，原批次变化后拒绝写入 | 11 | 7 | 9 | [regression-flow.spec.ts:103](../tests/regression-flow.spec.ts#L103) |
| 通过 | 轮次复盘预填原话，未知预期需人选定，重复加入不增加权重，Esc 仅关闭最上层 | 9 | 8 | 5 | [regression-flow.spec.ts:130](../tests/regression-flow.spec.ts#L130) |
| 通过 | 漏识别时从样本修改并保存关键词，返回原处验证修复，复测本批不改动其他结果 | 18 | 11 | 12 | [regression-flow.spec.ts:164](../tests/regression-flow.spec.ts#L164) |
| 通过 | 规则改坏后标出新增失败，移动端修改输入不沿用上一次判定 | 14 | 9 | 10 | [regression-flow.spec.ts:197](../tests/regression-flow.spec.ts#L197) |
| 通过 | CSV 原话批量转回归，脱敏后试跑、跳意图返回、仅收录确认项、运行正式回归并重载 | 22 | 22 | 11 | [regression-flow.spec.ts:40](../tests/regression-flow.spec.ts#L40) |
| 通过 | 确认上线期间撤销并重提，不会把旧确认框移到新申请 | 3 | 5 | 5 | [release-continuity.spec.ts:118](../tests/release-continuity.spec.ts#L118) |
| 通过 | 长实验名在窄屏审批与确认窗口中完整换行，申请编号可见 | 1 | 4 | 4 | [release-continuity.spec.ts:138](../tests/release-continuity.spec.ts#L138) |
| 通过 | 从默认上线页核查详情时有新实验，返回后说明仍绑定原报告 | 5 | 9 | 7 | [release-continuity.spec.ts:29](../tests/release-continuity.spec.ts#L29) |
| 通过 | 查看已撤销的申请，经指标观测回到发布仍是该申请，不切换到同报告的新申请 | 6 | 16 | 4 | [release-continuity.spec.ts:54](../tests/release-continuity.spec.ts#L54) |
| 通过 | 审批核查实验后返回保留意见，原申请被替换时不沿用意见 | 2 | 5 | 6 | [release-continuity.spec.ts:92](../tests/release-continuity.spec.ts#L92) |
| 通过 | 确认上线时另一窗口保存意图规则，旧确认失效且不能沿用原报告 | 10 | 6 | 7 | [release.spec.ts:149](../tests/release.spec.ts#L149) |
| 通过 | 上线门禁按真实样本拦截，修改门槛后提交、确认、复验并恢复对应备份 | 18 | 15 | 9 | [release.spec.ts:179](../tests/release.spec.ts#L179) |
| 通过 | 提交管理员不能自审，另一位管理员批准后允许上线，刷新保留审批记录 | 9 | 12 | 7 | [release.spec.ts:295](../tests/release.spec.ts#L295) |
| 通过 | 提交管理员不能自审，另一位管理员驳回后禁止上线，刷新保留审批记录 | 9 | 12 | 7 | [release.spec.ts:295](../tests/release.spec.ts#L295) |
| 通过 | 撤销待上线申请后旧页面不能发布，重新申请使用新编号，原策略和版本不变 | 11 | 6 | 7 | [release.spec.ts:360](../tests/release.spec.ts#L360) |
| 通过 | 流程引导保留候选参数，策略配置经评测回到门禁，查看实验后可返回 | 11 | 8 | 8 | [release.spec.ts:391](../tests/release.spec.ts#L391) |
| 通过 | 另一窗口修改同一用例时上线门禁立即失效，旧检查回执不能恢复通过 | 16 | 16 | 7 | [release.spec.ts:78](../tests/release.spec.ts#L78) |
| 通过 | 普通批量质检先核对淘汰影响，取消无写入，并发改变范围后需重新预览 | 7 | 46 | 9 | [review-retention.spec.ts:196](../tests/review-retention.spec.ts#L196) |
| 通过 | 新增两条刚好达到 500 条，预览无替换，不要求额外确认 | 2 | 5 | 9 | [review-retention.spec.ts:225](../tests/review-retention.spec.ts#L225) |
| 通过 | 改版核查在窄屏下逐层退出，确认后仅替换预览的历史记录且不重新绑定文档 | 10 | 37 | 13 | [review-retention.spec.ts:239](../tests/review-retention.spec.ts#L239) |
| 通过 | 已登录工作台不加载客户及登录入口，访客模块下载失败可手动刷新恢复会话 | 4 | 5 | 9 | [role-entry.spec.ts:7](../tests/role-entry.spec.ts#L7) |
| 通过 | 企业管理员调整运营角色，员工实时退出，权限交接后仅剩的管理员受保护 | 21 | 18 | 8 | [roles.spec.ts:4](../tests/roles.spec.ts#L4) |
| 通过 | 从轮次列表限定范围，跨会话保留最多四个案例并更换基准 | 13 | 7 | 4 | [rule-cases.spec.ts:161](../tests/rule-cases.spec.ts#L161) |
| 通过 | 规则、提示词与知识星图双向定位轮次，跨维度对比、人工增删本体标签、返回与窄屏 | 45 | 44 | 9 | [rule-cases.spec.ts:6](../tests/rule-cases.spec.ts#L6) |
| 通过 | 坐席在实时列表、人工接管和窄屏任务中能区分沙盒与普通会话 | 15 | 14 | 7 | [sandbox-desk.spec.ts:5](../tests/sandbox-desk.spec.ts#L5) |
| 通过 | 正式回归仅检查路由，沙盒优先使用两项工具结果，独立对话用例检查模型回复，均不改正式结果 | 34 | 32 | 5 | [sandbox-evaluation.spec.ts:108](../tests/sandbox-evaluation.spec.ts#L108) |
| 通过 | 仿真会话按次锁定沙盒，未配模拟结果不调用外部服务，显式退出后恢复调用 | 44 | 32 | 9 | [sandbox-simulation.spec.ts:7](../tests/sandbox-simulation.spec.ts#L7) |
| 通过 | 同一 POST 草稿从真实切到沙盒再返回，模拟缺项、错误和成功均不外发，真实执行重新确认 | 24 | 13 | 4 | [sandbox-trial.spec.ts:7](../tests/sandbox-trial.spec.ts#L7) |
| 通过 | 会话渠道下拉框显示当前值，展开后支持键盘选择和清空 | 5 | 19 | 3 | [select-fields.spec.ts:2](../tests/select-fields.spec.ts#L2) |
| 通过 | 会话 APM 查看会话与事件列表均定位当前选中轮，返回保持节点和会话 | 15 | 48 | 3 | [session-apm-return.spec.ts:5](../tests/session-apm-return.spec.ts#L5) |
| 通过 | 会话 APM 按字段区分本地估算与模型上报，拆分总数和明确零不污染合计 | 6 | 19 | 3 | [session-apm.spec.ts:7](../tests/session-apm.spec.ts#L7) |
| 通过 | 会话 APM 顺着多意图依赖定位到模型调用、原始事件和失败轮次 | 13 | 21 | 3 | [session-apm.spec.ts:86](../tests/session-apm.spec.ts#L86) |
| 通过 | 深链刷新保持会话顺序，按轮次展开、差异筛选、搜索和下钻返回均不改变未读 | 7 | 21 | 3 | [session-compare.spec.ts:103](../tests/session-compare.spec.ts#L103) |
| 通过 | 默认最近两条，混合链接去重并忽略无效编号，窄屏可在局部滚动区操作第四列 | 1 | 11 | 3 | [session-compare.spec.ts:148](../tests/session-compare.spec.ts#L148) |
| 通过 | 从轮次进入对比，按原话筛选并查看耗时，实时更新保留列顺序并对齐新消息 | 10 | 30 | 3 | [session-compare.spec.ts:171](../tests/session-compare.spec.ts#L171) |
| 通过 | 从当前会话选择对比，搜索保留已选项，扩至四列后切换基准、移除并打开原会话 | 12 | 23 | 3 | [session-compare.spec.ts:63](../tests/session-compare.spec.ts#L63) |
| 通过 | 窄屏失效会话入口可返回列表，筛选清空后能继续，返回不产生循环 | 7 | 7 | 3 | [session-continuity.spec.ts:107](../tests/session-continuity.spec.ts#L107) |
| 通过 | 选中的会话不符合列表筛选时提供原地恢复入口 | 3 | 3 | 4 | [session-continuity.spec.ts:127](../tests/session-continuity.spec.ts#L127) |
| 通过 | 搜索历史消息准确定位，链接只带编号，回退恢复上下文，失效链接可恢复 | 7 | 11 | 3 | [session-continuity.spec.ts:64](../tests/session-continuity.spec.ts#L64) |
| 通过 | 工作台创建和消息提交收到损坏响应，重试不重复建会话、消息或审批 | 13 | 10 | 6 | [session-continuity.spec.ts:7](../tests/session-continuity.spec.ts#L7) |
| 通过 | 会话及接管身份隔离文字和附件，返回时恢复消息滚动位置 | 8 | 10 | 6 | [session-return.spec.ts:28](../tests/session-return.spec.ts#L28) |
| 通过 | 卡片可跳转到关联任务、模板与链路，返回时保留筛选和草稿 | 7 | 12 | 4 | [session-return.spec.ts:5](../tests/session-return.spec.ts#L5) |
| 通过 | 运营直达设置子页均不得加载管理员账户或表单 | 0 | 6 | 3 | [settings-sections.spec.ts:126](../tests/settings-sections.spec.ts#L126) |
| 通过 | 工作空间独立配置，返回恢复未保存输入，仅提交改动的字段 | 8 | 11 | 5 | [settings-sections.spec.ts:20](../tests/settings-sections.spec.ts#L20) |
| 通过 | 审计按事件编号查找，点击定位确切事件，返回恢复查询和分页 | 7 | 13 | 4 | [settings-sections.spec.ts:61](../tests/settings-sections.spec.ts#L61) |
| 通过 | 账户与角色只有账户管理，三个设置入口支持英文和手机宽度 | 5 | 12 | 4 | [settings-sections.spec.ts:95](../tests/settings-sections.spec.ts#L95) |
| 通过 | 策略流程指引保存可选步骤，刷新后仍可在偏好、配置、观测和A/B 实验间导航 | 7 | 12 | 7 | [strategy-guide.spec.ts:11](../tests/strategy-guide.spec.ts#L11) |
| 通过 | 系统 APM 从 SDK 证据查看真实回传字段，批次选择可带入分层评测 | 7 | 11 | 8 | [strategy-guide.spec.ts:110](../tests/strategy-guide.spec.ts#L110) |
| 通过 | 运营只读工作空间流程指引，运行策略隐藏的步骤在打断控制仍可使用 | 0 | 5 | 3 | [strategy-guide.spec.ts:55](../tests/strategy-guide.spec.ts#L55) |
| 通过 | A/B 分组按样本留存，进入门禁仍核对完整报告，流程点击不自动发布 | 8 | 9 | 6 | [strategy-guide.spec.ts:76](../tests/strategy-guide.spec.ts#L76) |
| 通过 | 直达能力和意图详情关闭后保留分类，刷新、后退都不重开弹窗 | 2 | 9 | 3 | [studio-navigation.spec.ts:37](../tests/studio-navigation.spec.ts#L37) |
| 通过 | 搜索打开的智能体关闭后可重新搜索，返回列表保留筛选且无重复历史 | 12 | 13 | 4 | [studio-navigation.spec.ts:4](../tests/studio-navigation.spec.ts#L4) |
| 通过 | 跳转模型配置后返回智能体草稿，取消后不保留输入 | 7 | 6 | 3 | [studio-navigation.spec.ts:56](../tests/studio-navigation.spec.ts#L56) |
| 通过 | creates a version after evaluation and restores the prior policy through the UI | 7 | 3 | 6 | [studio.spec.ts:147](../tests/studio.spec.ts#L147) |
| 通过 | binds an editable workflow, previews without side effects, persists and runs an agent | 28 | 15 | 10 | [studio.spec.ts:4](../tests/studio.spec.ts#L4) |
| 通过 | 通过 OpenAPI 配置能力和意图，未授权时预览，解除关联并删除后刷新核对 | 18 | 13 | 8 | [studio.spec.ts:95](../tests/studio.spec.ts#L95) |
| 通过 | 平台更名部分成功后重载页面能发现待同步，并以同名重试直至工作空间落库 | 7 | 6 | 5 | [tenant-consistency.spec.ts:5](../tests/tenant-consistency.spec.ts#L5) |
| 通过 | 手机租户管理 · 长名称和入口不溢出，深色模式下可编辑 | 9 | 7 | 5 | [tenants.spec.ts:115](../tests/tenants.spec.ts#L115) |
| 通过 | 平台创建租户、复制两个入口、租户登录与访客咨询、重命名和启停 | 32 | 28 | 13 | [tenants.spec.ts:4](../tests/tenants.spec.ts#L4) |
| 通过 | 统计加载重试、服务端自然日跨度、筛选交集、窄屏深色英文与键盘趋势提示 | 12 | 12 | 3 | [token-usage.spec.ts:100](../tests/token-usage.spec.ts#L100) |
| 通过 | 跨租户按功能与模型名合并，隔离调用原文，个人配对触发独立的用量刷新 | 15 | 26 | 4 | [token-usage.spec.ts:188](../tests/token-usage.spec.ts#L188) |
| 通过 | 同一连接当天换模型后，历史用量、调用明细和配置总账可以分别核对 | 6 | 16 | 4 | [token-usage.spec.ts:317](../tests/token-usage.spec.ts#L317) |
| 通过 | 工作台调用实时更新 Token 用量，分辨缺报并只为会话打开链路 | 10 | 22 | 5 | [token-usage.spec.ts:7](../tests/token-usage.spec.ts#L7) |
| 通过 | 英文手机上停用主题约束，保留上次有效配置并能继续编辑 | 10 | 6 | 4 | [topic.spec.ts:113](../tests/topic.spec.ts#L113) |
| 通过 | 智能体主题约束仅办理已选子树，混合诉求、连续偏离和主动换题可在会话及轮次复核 | 30 | 35 | 5 | [topic.spec.ts:23](../tests/topic.spec.ts#L23) |
| 通过 | 本地模型按确认次数实际生成，锁定原文和采样，评分后导出组内奖励 | 11 | 7 | 7 | [training-links.spec.ts:110](../tests/training-links.spec.ts#L110) |
| 通过 | 逐轮定位上下文问题，改写并导出轨迹，不把未评轮次算作通过 | 31 | 12 | 7 | [training-links.spec.ts:182](../tests/training-links.spec.ts#L182) |
| 通过 | 从原话连续标注，回看来源后恢复编辑，整段会话可评最终得分 | 21 | 13 | 6 | [training-links.spec.ts:7](../tests/training-links.spec.ts#L7) |
| 通过 | 从偏好实验带入同题不同回答，人工确认后才会新增标注 | 5 | 6 | 9 | [training-links.spec.ts:72](../tests/training-links.spec.ts#L72) |
| 通过 | 从会话中段标注多轮轨迹，返回时恢复复核位置，新样本从首轮开始 | 27 | 23 | 6 | [training-return.spec.ts:4](../tests/training-return.spec.ts#L4) |
| 通过 | 窄屏下中英双语八类表单可达，保护草稿、核对不兼容的导出并删除当前记录 | 35 | 26 | 7 | [training.spec.ts:189](../tests/training.spec.ts#L189) |
| 通过 | 删除正在修订的记录时保留未保存正文，重新提交后从首版开始 | 11 | 7 | 7 | [training.spec.ts:251](../tests/training.spec.ts#L251) |
| 通过 | 手动标注八类样本，修订后逐一核验十种 JSONL 导出及跳过规则 | 110 | 39 | 7 | [training.spec.ts:35](../tests/training.spec.ts#L35) |
| 通过 | 只续接原审批的轮次可双向定位，回看任务后保留筛选，审批不重复 | 8 | 17 | 3 | [turn-continuation.spec.ts:6](../tests/turn-continuation.spec.ts#L6) |
| 通过 | 轮次筛选证据、试跑和下钻，返回恢复事件与阅读位置，复制直链和按键翻轮 | 13 | 15 | 4 | [turn-drilldown.spec.ts:5](../tests/turn-drilldown.spec.ts#L5) |
| 通过 | 320px 内联归因、连续收录与查看 Badcase，保留原话、来源和多行期望 | 20 | 38 | 4 | [turn-review.spec.ts:111](../tests/turn-review.spec.ts#L111) |
| 通过 | 全部轮次中跳过已复核和已收录的轮次，保存失败时保留当前轮且允许手动重试 | 16 | 33 | 5 | [turn-review.spec.ts:182](../tests/turn-review.spec.ts#L182) |
| 通过 | 回看上一条可复测路由，核对案例后携带原话进入话术调优并回到原轮 | 16 | 27 | 6 | [turn-review.spec.ts:225](../tests/turn-review.spec.ts#L225) |
| 通过 | 键盘跳过、标记和通过，编辑时字母和方向键仅影响草稿 | 11 | 16 | 5 | [turn-review.spec.ts:285](../tests/turn-review.spec.ts#L285) |
| 通过 | 从中段通过，按筛选顺序前进并回绕，最后一轮停留；通过和撤销在刷新后可核验 | 11 | 30 | 4 | [turn-review.spec.ts:71](../tests/turn-review.spec.ts#L71) |
| 通过 | 原轮修正规则后复测由失败转通过，未重办或审批原任务 | 13 | 3 | 6 | [turn-tree.spec.ts:113](../tests/turn-tree.spec.ts#L113) |
| 通过 | 多意图按历史计划顺序显示，父子能定位且各自链接到原执行任务 | 7 | 14 | 5 | [turn-tree.spec.ts:30](../tests/turn-tree.spec.ts#L30) |
| 通过 | 跨轮诉求从挂起到恢复可双向定位，手机英文可上下翻轮并返回原列表 | 14 | 11 | 3 | [turn-tree.spec.ts:77](../tests/turn-tree.spec.ts#L77) |
| 通过 | 轮次观测从原话下钻并定位、复制地址重开、收录 Badcase、回到筛选 | 8 | 12 | 3 | [turns.spec.ts:5](../tests/turns.spec.ts#L5) |
| 通过 | 新建会话回滚后重试，工作台、数据库和创建事件都只有一条 | 4 | 4 | 4 | [ui-commit-chain.spec.ts:110](../tests/ui-commit-chain.spec.ts#L110) |
| 通过 | 智能接待写入失败保留草稿，原样重发后仅落库一次 · interaction.backchannel | 4 | 4 | 5 | [ui-commit-chain.spec.ts:160](../tests/ui-commit-chain.spec.ts#L160) |
| 通过 | 智能接待写入失败保留草稿，原样重发后仅落库一次 · message.received | 4 | 5 | 5 | [ui-commit-chain.spec.ts:160](../tests/ui-commit-chain.spec.ts#L160) |
| 通过 | 撤单完成写入失败时双端只报回滚，重试重新审批后只产生一次成功回执 | 10 | 14 | 12 | [ui-commit-chain.spec.ts:211](../tests/ui-commit-chain.spec.ts#L211) |
| 通过 | 预算保存失败不改变生效值，保留输入并可原样重试 | 5 | 4 | 5 | [ui-commit-chain.spec.ts:260](../tests/ui-commit-chain.spec.ts#L260) |
| 通过 | 任务入队回滚后不残留待执行任务，访客看到未执行提示并可重新发起 | 5 | 4 | 5 | [ui-commit-chain.spec.ts:296](../tests/ui-commit-chain.spec.ts#L296) |
| 通过 | 审批写入失败后，管理员重载页面仍应看到与 SQLite 一致的待审批状态 | 6 | 7 | 10 | [ui-commit-chain.spec.ts:6](../tests/ui-commit-chain.spec.ts#L6) |
| 通过 | 人工接待写入失败后，访客原样重试，确认回执须对应一条已落库消息 | 5 | 5 | 6 | [ui-commit-chain.spec.ts:62](../tests/ui-commit-chain.spec.ts#L62) |
| 通过 | 客户用账户登录、结束后开启新咨询，重新登录可看历史，停用后两个窗口同步退出 | 25 | 15 | 13 | [ui-conversation-chain.spec.ts:15](../tests/ui-conversation-chain.spec.ts#L15) |
| 通过 | 访客语音提交临时转写和终稿，工作台收到同一轮次，打断后回到文字并刷新核对 | 6 | 13 | 12 | [ui-conversation-chain.spec.ts:190](../tests/ui-conversation-chain.spec.ts#L190) |
| 通过 | 关闭打断时，播报结束后 20 ms 到达的新终稿不能抢在已排队的终稿前面 | 4 | 6 | 7 | [ui-conversation-chain.spec.ts:229](../tests/ui-conversation-chain.spec.ts#L229) |
| 通过 | 访客在工作台消息送达前转人工，服务端拒绝过期身份，切回 AI 后按原身份重试 | 10 | 13 | 14 | [ui-conversation-chain.spec.ts:75](../tests/ui-conversation-chain.spec.ts#L75) |
| 通过 | 访客申请取消后尚待审批，工作台导入不能把未派发的任务算成已执行工具 | 7 | 5 | 12 | [ui-evaluation-chain.spec.ts:101](../tests/ui-evaluation-chain.spec.ts#L101) |
| 通过 | 粘贴绝对时间事件，按识别阶段差值评估 P95，重载后核对链路节点和快照 | 17 | 9 | 10 | [ui-evaluation-chain.spec.ts:111](../tests/ui-evaluation-chain.spec.ts#L111) |
| 通过 | 回复检查按适用意图批量保存，人工复核后重载保留原判与复核理由 | 22 | 17 | 13 | [ui-evaluation-chain.spec.ts:152](../tests/ui-evaluation-chain.spec.ts#L152) |
| 通过 | 访客跨订单查询，工作台按实际派发顺序导入工具并按同序预期评分 | 14 | 8 | 14 | [ui-evaluation-chain.spec.ts:65](../tests/ui-evaluation-chain.spec.ts#L65) |
| 通过 | 知识星图双窗口编辑冲突保留草稿，实体与关系可保存、重载、修改及删除 | 36 | 23 | 11 | [ui-graph-chain.spec.ts:4](../tests/ui-graph-chain.spec.ts#L4) |
| 通过 | 企业接入从页面拉取知识，刷新后核对草稿、删除，并验证凭证轮换和撤销 | 14 | 13 | 8 | [ui-knowledge-chain.spec.ts:25](../tests/ui-knowledge-chain.spec.ts#L25) |
| 通过 | 平台草稿经批量审核发布，检索命中，撤回后消失并永久删除测试草稿 | 25 | 8 | 9 | [ui-knowledge-chain.spec.ts:79](../tests/ui-knowledge-chain.spec.ts#L79) |
| 通过 | 工作台用本机语音合成和转写查单，员工及访客都能播完服务端合成的答复 | 15 | 8 | 14 | [ui-local-voice.spec.ts:39](../tests/ui-local-voice.spec.ts#L39) |
| 通过 | feishu 卡片试发返回业务拒绝，取消重试无副作用，确认重试只更新原记录并在刷新后保留 | 19 | 7 | 8 | [ui-notification-chain.spec.ts:14](../tests/ui-notification-chain.spec.ts#L14) |
| 通过 | wecom 卡片试发返回业务拒绝，取消重试无副作用，确认重试只更新原记录并在刷新后保留 | 18 | 8 | 8 | [ui-notification-chain.spec.ts:14](../tests/ui-notification-chain.spec.ts#L14) |
| 通过 | 访客申请撤单，管理员退出确认后再批准，客户即时及刷新后只收到一次成功回执 | 8 | 8 | 11 | [ui-operations-chain.spec.ts:155](../tests/ui-operations-chain.spec.ts#L155) |
| 通过 | 已发货订单撤单失败，管理员重试需再次审批，客户两次收到失败原因 | 10 | 14 | 12 | [ui-operations-chain.spec.ts:174](../tests/ui-operations-chain.spec.ts#L174) |
| 通过 | 管理员取消待审批任务，访客应收到撤销结果 | 6 | 8 | 11 | [ui-operations-chain.spec.ts:192](../tests/ui-operations-chain.spec.ts#L192) |
| 通过 | 另一窗口撤回撤单权限，旧审批不能修改订单，客户刷新后仍只看到一次拒绝回执 | 10 | 10 | 12 | [ui-operations-chain.spec.ts:203](../tests/ui-operations-chain.spec.ts#L203) |
| 通过 | 两步查询先审批后置任务，暂停后完成前置任务，继续后才向客户回传物流 | 24 | 16 | 15 | [ui-operations-chain.spec.ts:233](../tests/ui-operations-chain.spec.ts#L233) |
| 通过 | 画布创建和修改流程，智能体授权、复制和启停，客户实跑后解除删除限制 | 40 | 21 | 13 | [ui-operations-chain.spec.ts:51](../tests/ui-operations-chain.spec.ts#L51) |
| 通过 | 同一评审的两个窗口发生冲突后重新加载，交换批次及改判均仅保留一票 | 35 | 17 | 11 | [ui-preference-chain.spec.ts:149](../tests/ui-preference-chain.spec.ts#L149) |
| 通过 | 运营纠正留出题后重训，管理员发布并恢复排序，未投票者主动揭示建议 | 49 | 31 | 14 | [ui-preference-chain.spec.ts:85](../tests/ui-preference-chain.spec.ts#L85) |
| 通过 | 智能体主题约束保存后生效，主题外连续两轮分别提示边界和引导且不执行额外任务 | 25 | 10 | 7 | [ui-topic-chain.spec.ts:5](../tests/ui-topic-chain.spec.ts#L5) |
| 通过 | 重复访问能力中心或打开已失效的能力链接，新能力保存后仍可授权与绑定意图 | 16 | 15 | 4 | [ux-connectors.spec.ts:31](../tests/ux-connectors.spec.ts#L31) |
| 通过 | 窄屏注册中新增、纠错和启停连接器不丢能力草稿，独立令牌不随绑定转移 | 32 | 31 | 6 | [ux-connectors.spec.ts:57](../tests/ux-connectors.spec.ts#L57) |
| 通过 | 更换模型服务后清空草稿密钥，获取新地址的列表与保存都不携带原密钥 | 8 | 3 | 5 | [ux-forms.spec.ts:108](../tests/ux-forms.spec.ts#L108) |
| 通过 | 模型保存后仅清除遮挡结果的筛选，取消编辑、符合搜索时保留原条件 | 13 | 6 | 5 | [ux-forms.spec.ts:156](../tests/ux-forms.spec.ts#L156) |
| 通过 | 键盘清空预算与单价不可提交，只有明确填入零才取消限额 | 12 | 10 | 5 | [ux-forms.spec.ts:29](../tests/ux-forms.spec.ts#L29) |
| 通过 | 知识保存回执延迟时禁止修改、关闭和重复提交，重开后内容一致 | 6 | 10 | 4 | [ux-forms.spec.ts:63](../tests/ux-forms.spec.ts#L63) |
| 通过 | 链路页回放不随其他客户的新消息改名，关闭后仍可查看最新链路 | 4 | 7 | 3 | [ux-operations.spec.ts:121](../tests/ux-operations.spec.ts#L121) |
| 通过 | 坐席确认结束时他人已结束会话，关闭失效确认并可重新定位到已结束列表 | 5 | 5 | 4 | [ux-operations.spec.ts:140](../tests/ux-operations.spec.ts#L140) |
| 通过 | 移动端列表和搜索不会把隐藏会话标为已读，打开后读回执生效，详情可关闭并返回 | 5 | 8 | 4 | [ux-operations.spec.ts:164](../tests/ux-operations.spec.ts#L164) |
| 通过 | 沙盒会话和审批明确标识模拟范围，确认后真实订单不变 | 6 | 10 | 4 | [ux-operations.spec.ts:196](../tests/ux-operations.spec.ts#L196) |
| 通过 | 评估状态切换和返回保留搜索与智能体，搜索内容不进入 URL 和历史记录 | 5 | 9 | 4 | [ux-operations.spec.ts:226](../tests/ux-operations.spec.ts#L226) |
| 通过 | 审批默认任务时新请求插队，确认框仍固定原订单，只批准原任务 | 3 | 9 | 6 | [ux-operations.spec.ts:37](../tests/ux-operations.spec.ts#L37) |
| 通过 | 同事取消待审批任务后，弹窗解释状态变化，不能再批准 | 2 | 3 | 5 | [ux-operations.spec.ts:63](../tests/ux-operations.spec.ts#L63) |
| 通过 | 审批连接器任务时能核对服务地址、请求方法和相对路径，取消确认后不执行 | 2 | 6 | 5 | [ux-operations.spec.ts:76](../tests/ux-operations.spec.ts#L76) |
| 通过 | 试调切换真实与模拟模式不清除已编辑的 JSON，选择未配置后不提交旧数据 | 13 | 7 | 4 | [ux-sandbox.spec.ts:109](../tests/ux-sandbox.spec.ts#L109) |
| 通过 | 沙盒评估定位隐藏的错误字段，修复并返回配置后保留所选能力和输入 | 12 | 6 | 4 | [ux-sandbox.spec.ts:138](../tests/ux-sandbox.spec.ts#L138) |
| 通过 | 侧栏切换仿真频道时沿用沙盒，文字不会触达模型服务 | 8 | 3 | 5 | [ux-sandbox.spec.ts:167](../tests/ux-sandbox.spec.ts#L167) |
| 通过 | 取消交互设置后仍沿用已确认的沙盒，不能向真实模型发送下一条消息 | 10 | 3 | 5 | [ux-sandbox.spec.ts:76](../tests/ux-sandbox.spec.ts#L76) |
| 通过 | 小屏切换仿真频道保留输入草稿，反复切换沙盒后仍可恢复模型设置 | 11 | 4 | 3 | [ux-sandbox.spec.ts:90](../tests/ux-sandbox.spec.ts#L90) |
| 通过 | 通知区分同一能力下两位客户的沙盒和非沙盒任务，点开后核对任务编号 | 2 | 5 | 4 | [ux-shell.spec.ts:125](../tests/ux-shell.spec.ts#L125) |
| 通过 | 自定义意图分类可用 audio、history、interruptions，不会跳到语音设置 | 3 | 6 | 3 | [ux-shell.spec.ts:163](../tests/ux-shell.spec.ts#L163) |
| 通过 | 触屏导航 › 触摸菜单、任务状态、清除筛选和遮罩，切换方向时输入区仍可点按 | 10 | 15 | 4 | [ux-shell.spec.ts:192](../tests/ux-shell.spec.ts#L192) |
| 通过 | 外观设置关闭后立即转到知识星图的下拉框，下一帧不会抢回焦点 | 3 | 3 | 5 | [ux-shell.spec.ts:234](../tests/ux-shell.spec.ts#L234) |
| 通过 | 不预先点输入框，快捷键可直接输入、选择并返回，注册表单按 Esc 恢复焦点 | 9 | 7 | 3 | [ux-shell.spec.ts:48](../tests/ux-shell.spec.ts#L48) |
| 通过 | 搜索能定位连接器管理和沙盒评估，关闭后不自动执行，返回原页 | 8 | 9 | 4 | [ux-shell.spec.ts:69](../tests/ux-shell.spec.ts#L69) |
| 通过 | 手机收起的导航不接收 Tab，展开后焦点只在菜单内循环，横竖屏切换解除遮罩 | 9 | 15 | 3 | [ux-shell.spec.ts:8](../tests/ux-shell.spec.ts#L8) |
| 通过 | 运营助手在窄屏和横屏不会盖住表单，导航覆盖面板期间保留输入 | 5 | 7 | 3 | [ux-shell.spec.ts:94](../tests/ux-shell.spec.ts#L94) |
| 通过 | 全量回滚前展示独立打断验证，保护开启时屏蔽不安全的历史快照 | 0 | 5 | 3 | [version-scope.spec.ts:108](../tests/version-scope.spec.ts#L108) |
| 通过 | 快照回执期间锁定说明和版本，回滚前显示打断控制并核对确认范围 | 4 | 14 | 3 | [version-scope.spec.ts:47](../tests/version-scope.spec.ts#L47) |
| 通过 | 版本快照可定位失败案例，返回保留说明，门禁开启时不可缩减检查范围 | 6 | 9 | 3 | [version-scope.spec.ts:5](../tests/version-scope.spec.ts#L5) |
| 通过 | 工作台在回复生成期间附和，完整回复仍播报一次 | 1 | 7 | 5 | [voice-backchannel.spec.ts:123](../tests/voice-backchannel.spec.ts#L123) |
| 通过 | 访客在回复生成期间附和，完整回复仍播报一次 | 2 | 6 | 6 | [voice-backchannel.spec.ts:123](../tests/voice-backchannel.spec.ts#L123) |
| 通过 | 流式回复在附和前缀期间完成，等终稿确认后开始播报 | 1 | 6 | 5 | [voice-backchannel.spec.ts:149](../tests/voice-backchannel.spec.ts#L149) |
| 通过 | 附和后主动打断仍可用，保留片段不自动朗读，允许手工回听 | 3 | 8 | 6 | [voice-backchannel.spec.ts:169](../tests/voice-backchannel.spec.ts#L169) |
| 通过 | 访客附和词未识别完整时关闭麦克风，原播报恢复且不提交半句话 | 4 | 7 | 7 | [voice-backchannel.spec.ts:190](../tests/voice-backchannel.spec.ts#L190) |
| 通过 | 访客持续附和超过回执窗口，等待时静音仍可收听一次，返回文字后再进语音不重播 | 5 | 10 | 6 | [voice-backchannel.spec.ts:213](../tests/voice-backchannel.spec.ts#L213) |
| 通过 | 访客等待权限时可以取消，迟到的授权释放设备且不会关闭正在使用的新麦克风 | 5 | 7 | 4 | [voice-backchannel.spec.ts:246](../tests/voice-backchannel.spec.ts#L246) |
| 通过 | 访客浏览器识别遵循刚保存的附和词，服务端仅返回本段判定，不向其他访客开放 | 4 | 3 | 10 | [voice-backchannel.spec.ts:291](../tests/voice-backchannel.spec.ts#L291) |
| 通过 | 访客终稿纠正了临时误识别，迟到的打断判定不能截断仍在生成的回复 | 2 | 3 | 6 | [voice-backchannel.spec.ts:343](../tests/voice-backchannel.spec.ts#L343) |
| 通过 | 手动打断时保留混合轮次，模型续接原话和片段，查单不重跑 | 2 | 10 | 6 | [voice-context.spec.ts:10](../tests/voice-context.spec.ts#L10) |
| 通过 | 语音插话的打断请求迟到时保留混合轮次，模型续接原话和片段，查单不重跑 | 1 | 9 | 6 | [voice-context.spec.ts:10](../tests/voice-context.spec.ts#L10) |
| 通过 | 访客点击退出立即关闭收音和播报，延迟的识别终稿不产生新消息 | 3 | 9 | 7 | [voice-logout.spec.ts:115](../tests/voice-logout.spec.ts#L115) |
| 通过 | 退出失败后迟到的语音建会回执不会开启麦克风，主动重试沿用原会话 | 5 | 5 | 4 | [voice-logout.spec.ts:140](../tests/voice-logout.spec.ts#L140) |
| 通过 | 运营退出期间立即释放麦克风并拒绝迟到的转写 | 6 | 13 | 4 | [voice-logout.spec.ts:194](../tests/voice-logout.spec.ts#L194) |
| 通过 | 运营退出期间迟到的麦克风授权不应再开启收音 | 6 | 12 | 4 | [voice-logout.spec.ts:194](../tests/voice-logout.spec.ts#L194) |
| 通过 | 访客退出期间迟到的授权立即释放，退出失败也必须手动重开语音 | 5 | 11 | 4 | [voice-logout.spec.ts:92](../tests/voice-logout.spec.ts#L92) |
| 通过 | 访客关闭打断后逐轮提交终稿，慢请求与合成播报不能跳过语音回执 | 4 | 8 | 5 | [voice-order.spec.ts:6](../tests/voice-order.spec.ts#L6) |
| 通过 | 空终稿不解除下一段暂停，下一段普通临时稿即时打断并只提交一次终稿 | 1 | 6 | 7 | [voice-overlap.spec.ts:104](../tests/voice-overlap.spec.ts#L104) |
| 通过 | 新终稿取代暂停期间生成的上一轮回复，不启动旧播报 | 1 | 6 | 6 | [voice-overlap.spec.ts:120](../tests/voice-overlap.spec.ts#L120) |
| 通过 | 播报中手动打断不关闭正在识别的麦克风，终稿接续原会话且保留文字草稿 | 3 | 9 | 6 | [voice-overlap.spec.ts:134](../tests/voice-overlap.spec.ts#L134) |
| 通过 | 后续起话先于上一段附和终稿，直到最后一段确认才续播一次，保留每条回执 | 1 | 7 | 5 | [voice-overlap.spec.ts:89](../tests/voice-overlap.spec.ts#L89) |
| 通过 | 工作台浏览器识别的迟到临时稿不覆盖下一段 | 2 | 1 | 6 | [voice-partial-identity.spec.ts:10](../tests/voice-partial-identity.spec.ts#L10) |
| 通过 | 工作台语音桥的迟到临时稿不覆盖下一段 | 1 | 1 | 6 | [voice-partial-identity.spec.ts:10](../tests/voice-partial-identity.spec.ts#L10) |
| 通过 | 访客浏览器识别的迟到临时稿不覆盖下一段 | 3 | 1 | 7 | [voice-partial-identity.spec.ts:10](../tests/voice-partial-identity.spec.ts#L10) |
| 通过 | 访客语音桥的迟到临时稿不覆盖下一段 | 2 | 1 | 6 | [voice-partial-identity.spec.ts:10](../tests/voice-partial-identity.spec.ts#L10) |
| 通过 | 浏览器一直不回应授权时退出等待，迟到授权不抢占文字会话 | 5 | 5 | 5 | [voice-recovery.spec.ts:122](../tests/voice-recovery.spec.ts#L122) |
| 通过 | 已提交但响应丢失，重试复用会话和消息编号，新输入重新分配 | 8 | 7 | 3 | [voice-recovery.spec.ts:140](../tests/voice-recovery.spec.ts#L140) |
| 通过 | 真实网关收到转写取消，识别故障后重试，连接中止与迟到字幕不污染后续对话 | 14 | 15 | 9 | [voice-recovery.spec.ts:185](../tests/voice-recovery.spec.ts#L185) |
| 通过 | 慢建连只发起一次，取消迟到授权、拒绝后重试、语音和文字草稿并存、切页释放 | 10 | 18 | 6 | [voice-recovery.spec.ts:68](../tests/voice-recovery.spec.ts#L68) |
| 通过 | 消息尚未送达时点打断，收到会话回执后只打断同一输入，再次提问不重复处理 | 6 | 3 | 6 | [voice-replay.spec.ts:159](../tests/voice-replay.spec.ts#L159) |
| 通过 | 打断的回复不会自动播报，下一轮手动朗读该片段仍归原轮次 | 17 | 21 | 14 | [voice-replay.spec.ts:8](../tests/voice-replay.spec.ts#L8) |
| 通过 | 呼出语音在开场关闭打断时仍允许终稿退订，不等待播报结束 | 4 | 6 | 6 | [voice-ui.spec.ts:126](../tests/voice-ui.spec.ts#L126) |
| 通过 | 呼出语音在确认后关闭打断时仍允许终稿退订，不等待播报结束 | 4 | 9 | 7 | [voice-ui.spec.ts:126](../tests/voice-ui.spec.ts#L126) |
| 通过 | 模拟浏览器识别和播报，附和恢复播报，修正打断，关闭打断后顺序提交 | 3 | 11 | 7 | [voice-ui.spec.ts:60](../tests/voice-ui.spec.ts#L60) |
| 通过 | 同一条 Rust 语音连接里，Whisper 确认回访后切换底噪参数并在关闭打断时识别退订 | 5 | 5 | 7 | [voice-whisper-interruption.spec.ts:126](../tests/voice-whisper-interruption.spec.ts#L126) |
| 通过 | 流式回复中说话，Rust 分段和 Whisper 识别后原轮仍保留，插话只查单一次 | 4 | 5 | 7 | [voice-whisper-interruption.spec.ts:59](../tests/voice-whisper-interruption.spec.ts#L59) |
| 通过 | 语音和会话共享意图流星偏好，历史不重播，系统减弱动态时显示静态标签 | 8 | 14 | 3 | [workbench.spec.ts:4](../tests/workbench.spec.ts#L4) |
| 通过 | 运营流程通过知识编辑、命中测试、客户答复和撤回来验证内容生效范围 | 17 | 6 | 12 | [workbench.spec.ts:47](../tests/workbench.spec.ts#L47) |
| 通过 | 工作区版本可对比已验证快照与 A/B 上线，查看实验和操作前备份再返回保留筛选 | 8 | 22 | 5 | [workspace-history.spec.ts:25](../tests/workspace-history.spec.ts#L25) |
| 通过 | 工作区回滚记录直达目标与操作前备份，英文窄屏可交换对比并识别相同配置 | 9 | 11 | 3 | [workspace-history.spec.ts:85](../tests/workspace-history.spec.ts#L85) |
| 通过 | 租户和运营的子菜单、快捷搜索及直接链接使用相同权限 | 8 | 32 | 3 | [workspace-menu.spec.ts:130](../tests/workspace-menu.spec.ts#L130) |
| 通过 | 意图超出八项仍能直达当前项，合法的 all 名称不混入全部意图 | 4 | 14 | 3 | [workspace-menu.spec.ts:170](../tests/workspace-menu.spec.ts#L170) |
| 通过 | 分组折叠和预览不丢草稿，原有跨页链接、搜索和返回使用共同的归属 | 16 | 45 | 4 | [workspace-menu.spec.ts:20](../tests/workspace-menu.spec.ts#L20) |
| 通过 | 电话和形象会话高亮正确，APM 绑定所选会话，其他会话新事件不切换对象 | 2 | 19 | 3 | [workspace-menu.spec.ts:209](../tests/workspace-menu.spec.ts#L209) |
| 通过 | 从通话记录打开文本任务异常，清除旧筛选且能返回原列表 | 3 | 13 | 3 | [workspace-menu.spec.ts:237](../tests/workspace-menu.spec.ts#L237) |
| 通过 | 数据管理收拢会话，策略中的打断和虚拟形象设置可直达并保留返回路径 | 7 | 32 | 3 | [workspace-menu.spec.ts:261](../tests/workspace-menu.spec.ts#L261) |
| 通过 | 虚拟形象按智能体保存并同步两端，预览不触发收音、建会或播报请求，过期草稿不可覆盖 | 9 | 20 | 4 | [workspace-menu.spec.ts:282](../tests/workspace-menu.spec.ts#L282) |
| 通过 | 运营直接编辑卡片、话术，质检和开发单独导航，搜索与旧链接可往返 | 11 | 34 | 6 | [workspace-menu.spec.ts:345](../tests/workspace-menu.spec.ts#L345) |
| 通过 | 垫词别名直达同一场景，运营菜单和编辑器切换后按智能体共享草稿，回退不复活旧内容 | 19 | 61 | 6 | [workspace-menu.spec.ts:385](../tests/workspace-menu.spec.ts#L385) |
| 通过 | 业务操作可用旧名称搜索，原审批链接与中英文导航一致 | 6 | 23 | 3 | [workspace-menu.spec.ts:68](../tests/workspace-menu.spec.ts#L68) |
| 通过 | 窄侧栏可直接选择子页，浮层支持键盘、焦点回退、外部关闭与窗口底部定位 | 14 | 23 | 3 | [workspace-menu.spec.ts:91](../tests/workspace-menu.spec.ts#L91) |

## 浏览器请求清单

| 模块 | 请求 | 观察到该请求的场景文件（最多列三份） |
| --- | --- | --- |
| 员工 | `GET /auth/me` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts) |
| 员工 | `GET /events` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts) |
| 员工 | `GET /sessions/:id/messages/:id/attachments/:id` | [attachments.spec.ts](../tests/attachments.spec.ts)、[portal-attachments.spec.ts](../tests/portal-attachments.spec.ts) |
| 员工 | `POST /auth/login` | [ui-preference-chain.spec.ts](../tests/ui-preference-chain.spec.ts)、[delivery-resilience.spec.ts](../tests/delivery-resilience.spec.ts)、[desk-continuity.spec.ts](../tests/desk-continuity.spec.ts) |
| 员工 | `POST /auth/logout` | [desk.spec.ts](../tests/desk.spec.ts)、[operations-links.spec.ts](../tests/operations-links.spec.ts) |
| 员工 | `POST /sessions` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[ui-local-voice.spec.ts](../tests/ui-local-voice.spec.ts) |
| 员工 | `POST /models/speech` | [ui-local-voice.spec.ts](../tests/ui-local-voice.spec.ts)、[sandbox-simulation.spec.ts](../tests/sandbox-simulation.spec.ts)、[voice-replay.spec.ts](../tests/voice-replay.spec.ts) |
| 员工 | `POST /sessions/:id/messages` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[ui-local-voice.spec.ts](../tests/ui-local-voice.spec.ts)、[ui-topic-chain.spec.ts](../tests/ui-topic-chain.spec.ts) |
| 员工 | `POST /sessions/:id/partial` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[ui-topic-chain.spec.ts](../tests/ui-topic-chain.spec.ts)、[connection-reuse.spec.ts](../tests/connection-reuse.spec.ts) |
| 员工 | `POST /sessions/:id/interrupt` | [voice-backchannel.spec.ts](../tests/voice-backchannel.spec.ts)、[voice-context.spec.ts](../tests/voice-context.spec.ts)、[voice-overlap.spec.ts](../tests/voice-overlap.spec.ts) |
| 员工 | `POST /sessions/:id/takeover` | [desk.spec.ts](../tests/desk.spec.ts)、[interaction-concurrency.spec.ts](../tests/interaction-concurrency.spec.ts)、[portal-attachments.spec.ts](../tests/portal-attachments.spec.ts) |
| 员工 | `POST /sessions/:id/end` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[desk-continuity.spec.ts](../tests/desk-continuity.spec.ts)、[desk.spec.ts](../tests/desk.spec.ts) |
| 员工 | `POST /sessions/:id/read` | [customer-handoff.spec.ts](../tests/customer-handoff.spec.ts)、[delivery-resilience.spec.ts](../tests/delivery-resilience.spec.ts)、[desk-continuity.spec.ts](../tests/desk-continuity.spec.ts) |
| 员工 | `POST /sessions/:id/pause` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[desk-continuity.spec.ts](../tests/desk-continuity.spec.ts)、[desk.spec.ts](../tests/desk.spec.ts) |
| 员工 | `POST /sessions/:id/resume` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[customer-handoff.spec.ts](../tests/customer-handoff.spec.ts)、[desk-continuity.spec.ts](../tests/desk-continuity.spec.ts) |
| 员工 | `POST /sessions/:id/call` | [phone-flow.spec.ts](../tests/phone-flow.spec.ts)、[voice-ui.spec.ts](../tests/voice-ui.spec.ts)、[voice-whisper-interruption.spec.ts](../tests/voice-whisper-interruption.spec.ts) |
| 客户 | `GET /client/auth/me` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts) |
| 客户 | `GET /client/events` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts) |
| 客户 | `GET /client/sessions/:id/messages/:id/attachments/:id` | [portal-attachments.spec.ts](../tests/portal-attachments.spec.ts) |
| 客户 | `POST /client/auth/login` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts) |
| 客户 | `POST /client/auth/logout` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[history-continuity.spec.ts](../tests/history-continuity.spec.ts)、[voice-logout.spec.ts](../tests/voice-logout.spec.ts) |
| 客户 | `POST /client/sessions` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts) |
| 客户 | `POST /client/models/speech` | [ui-local-voice.spec.ts](../tests/ui-local-voice.spec.ts)、[voice-replay.spec.ts](../tests/voice-replay.spec.ts) |
| 客户 | `POST /client/auth/guest` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts) |
| 客户 | `POST /client/sessions/:id/messages` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts) |
| 客户 | `POST /client/sessions/:id/partial` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[voice-partial-identity.spec.ts](../tests/voice-partial-identity.spec.ts) |
| 客户 | `POST /client/sessions/:id/interrupt` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[voice-backchannel.spec.ts](../tests/voice-backchannel.spec.ts) |
| 客户 | `POST /client/sessions/:id/takeover` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[customer-handoff.spec.ts](../tests/customer-handoff.spec.ts) |
| 客户 | `POST /client/sessions/:id/end` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[ui-operations-chain.spec.ts](../tests/ui-operations-chain.spec.ts)、[cards.spec.ts](../tests/cards.spec.ts) |
| 客户 | `POST /client/sessions/:id/speech` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[voice-backchannel.spec.ts](../tests/voice-backchannel.spec.ts)、[voice-logout.spec.ts](../tests/voice-logout.spec.ts) |
| 任务 | `GET /exploration` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-operations-chain.spec.ts](../tests/ui-operations-chain.spec.ts)、[approval-dag.spec.ts](../tests/approval-dag.spec.ts) |
| 任务 | `GET /exploration/:id` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-operations-chain.spec.ts](../tests/ui-operations-chain.spec.ts)、[approval-dag.spec.ts](../tests/approval-dag.spec.ts) |
| 任务 | `POST /exploration` | [exploration.spec.ts](../tests/exploration.spec.ts) |
| 任务 | `POST /exploration/:id` | [exploration.spec.ts](../tests/exploration.spec.ts) |
| 运营助手 | `POST /copilot/pair` | [copilot.spec.ts](../tests/copilot.spec.ts) |
| 运营助手 | `POST /copilot/status` | [copilot.spec.ts](../tests/copilot.spec.ts) |
| 运营助手 | `POST /copilot/cancel` | [copilot.spec.ts](../tests/copilot.spec.ts) |
| 运营助手 | `POST /copilot/suggest` | [copilot-local.spec.ts](../tests/copilot-local.spec.ts)、[dashboard.spec.ts](../tests/dashboard.spec.ts)、[token-usage.spec.ts](../tests/token-usage.spec.ts) |
| 管理 | `GET /tenants` | [tenant-consistency.spec.ts](../tests/tenant-consistency.spec.ts)、[tenants.spec.ts](../tests/tenants.spec.ts) |
| 管理 | `GET /auth/users` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[admin.spec.ts](../tests/admin.spec.ts)、[challenge-review.spec.ts](../tests/challenge-review.spec.ts) |
| 管理 | `GET /auth/dashboard` | [copilot.spec.ts](../tests/copilot.spec.ts)、[dashboard-editor.spec.ts](../tests/dashboard-editor.spec.ts)、[dashboard-links.spec.ts](../tests/dashboard-links.spec.ts) |
| 管理 | `GET /auth/directory` | [directory-setup.spec.ts](../tests/directory-setup.spec.ts) |
| 管理 | `GET /scim/v2/Users` | [directory-setup.spec.ts](../tests/directory-setup.spec.ts) |
| 管理 | `GET /entry-settings` | [entry-setup.spec.ts](../tests/entry-setup.spec.ts) |
| 管理 | `GET /usage/tokens` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[admin.spec.ts](../tests/admin.spec.ts)、[models.spec.ts](../tests/models.spec.ts) |
| 管理 | `POST /tenants` | [tenants.spec.ts](../tests/tenants.spec.ts) |
| 管理 | `POST /auth/users` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[admin.spec.ts](../tests/admin.spec.ts)、[roles.spec.ts](../tests/roles.spec.ts) |
| 管理 | `POST /auth/directory` | [directory-setup.spec.ts](../tests/directory-setup.spec.ts) |
| 管理 | `POST /entry-settings` | [entry-setup.spec.ts](../tests/entry-setup.spec.ts) |
| 管理 | `POST /settings` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[admin.spec.ts](../tests/admin.spec.ts)、[settings-sections.spec.ts](../tests/settings-sections.spec.ts) |
| 管理 | `PUT /auth/users/:id` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[admin.spec.ts](../tests/admin.spec.ts)、[roles.spec.ts](../tests/roles.spec.ts) |
| 管理 | `PUT /auth/dashboard` | [dashboard-editor.spec.ts](../tests/dashboard-editor.spec.ts)、[dashboard.spec.ts](../tests/dashboard.spec.ts) |
| 管理 | `PATCH /tenants/:id` | [tenant-consistency.spec.ts](../tests/tenant-consistency.spec.ts)、[tenants.spec.ts](../tests/tenants.spec.ts) |
| 任务 | `POST /tasks/:id/approve` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-operations-chain.spec.ts](../tests/ui-operations-chain.spec.ts)、[connector-setup.spec.ts](../tests/connector-setup.spec.ts) |
| 任务 | `POST /tasks/:id/pause` | [ui-operations-chain.spec.ts](../tests/ui-operations-chain.spec.ts) |
| 任务 | `POST /tasks/:id/resume` | [ui-operations-chain.spec.ts](../tests/ui-operations-chain.spec.ts) |
| 任务 | `POST /tasks/:id/retry` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-operations-chain.spec.ts](../tests/ui-operations-chain.spec.ts) |
| 任务 | `POST /tasks/:id/cancel` | [ui-operations-chain.spec.ts](../tests/ui-operations-chain.spec.ts)、[exploration.spec.ts](../tests/exploration.spec.ts)、[interaction-concurrency.spec.ts](../tests/interaction-concurrency.spec.ts) |
| 任务 | `POST /tasks/:id/receipt` | [approval-dag.spec.ts](../tests/approval-dag.spec.ts) |
| 任务 | `POST /tasks/:id/accept` | [approval-dag.spec.ts](../tests/approval-dag.spec.ts) |
| 任务 | `POST /tasks/:id/reject` | [approval-dag.spec.ts](../tests/approval-dag.spec.ts) |
| 模型与语音 | `POST /models` | [ui-local-voice.spec.ts](../tests/ui-local-voice.spec.ts)、[model-commit.spec.ts](../tests/model-commit.spec.ts)、[models.spec.ts](../tests/models.spec.ts) |
| 模型与语音 | `POST /models/test` | [models.spec.ts](../tests/models.spec.ts)、[quick-model.spec.ts](../tests/quick-model.spec.ts)、[qwen-asr.spec.ts](../tests/qwen-asr.spec.ts) |
| 模型与语音 | `POST /models/discover` | [models.spec.ts](../tests/models.spec.ts)、[quick-model.spec.ts](../tests/quick-model.spec.ts)、[ux-forms.spec.ts](../tests/ux-forms.spec.ts) |
| 模型与语音 | `POST /models/transcribe` | [ui-local-voice.spec.ts](../tests/ui-local-voice.spec.ts)、[qwen-asr.spec.ts](../tests/qwen-asr.spec.ts)、[sandbox-simulation.spec.ts](../tests/sandbox-simulation.spec.ts) |
| 模型与语音 | `POST /models/:id/activate` | [model-commit.spec.ts](../tests/model-commit.spec.ts)、[models.spec.ts](../tests/models.spec.ts) |
| 模型与语音 | `POST /models/:id/deactivate` | [models.spec.ts](../tests/models.spec.ts) |
| 模型与语音 | `POST /interruption` | [ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[admin.spec.ts](../tests/admin.spec.ts)、[interruption-policy.spec.ts](../tests/interruption-policy.spec.ts) |
| 模型与语音 | `PUT /models/:id` | [models.spec.ts](../tests/models.spec.ts)、[qwen-asr.spec.ts](../tests/qwen-asr.spec.ts)、[ux-forms.spec.ts](../tests/ux-forms.spec.ts) |
| 模型与语音 | `DELETE /models/:id` | [models.spec.ts](../tests/models.spec.ts) |
| 配置 | `POST /agents` | [ui-operations-chain.spec.ts](../tests/ui-operations-chain.spec.ts)、[ui-topic-chain.spec.ts](../tests/ui-topic-chain.spec.ts)、[connection-reuse.spec.ts](../tests/connection-reuse.spec.ts) |
| 配置 | `POST /rules` | [connection-reuse.spec.ts](../tests/connection-reuse.spec.ts)、[connector-onboarding.spec.ts](../tests/connector-onboarding.spec.ts)、[connector-setup.spec.ts](../tests/connector-setup.spec.ts) |
| 配置 | `POST /flows` | [ui-operations-chain.spec.ts](../tests/ui-operations-chain.spec.ts)、[flow-save.spec.ts](../tests/flow-save.spec.ts)、[studio.spec.ts](../tests/studio.spec.ts) |
| 配置 | `POST /connections` | [connection-reuse.spec.ts](../tests/connection-reuse.spec.ts)、[connections.spec.ts](../tests/connections.spec.ts)、[ux-connectors.spec.ts](../tests/ux-connectors.spec.ts) |
| 配置 | `POST /capabilities` | [connection-binding.spec.ts](../tests/connection-binding.spec.ts)、[connection-reuse.spec.ts](../tests/connection-reuse.spec.ts)、[connector-onboarding.spec.ts](../tests/connector-onboarding.spec.ts) |
| 配置 | `POST /capabilities/test` | [connection-binding.spec.ts](../tests/connection-binding.spec.ts)、[connector-setup.spec.ts](../tests/connector-setup.spec.ts)、[interaction-sandbox-isolation.spec.ts](../tests/interaction-sandbox-isolation.spec.ts) |
| 配置 | `POST /mcp/discover` | [connection-binding.spec.ts](../tests/connection-binding.spec.ts)、[connector-setup.spec.ts](../tests/connector-setup.spec.ts) |
| 配置 | `POST /a2a/discover` | [connection-binding.spec.ts](../tests/connection-binding.spec.ts)、[connector-setup.spec.ts](../tests/connector-setup.spec.ts) |
| 配置 | `POST /evaluations` | [operations.spec.ts](../tests/operations.spec.ts)、[release.spec.ts](../tests/release.spec.ts)、[sandbox-evaluation.spec.ts](../tests/sandbox-evaluation.spec.ts) |
| 配置 | `POST /evaluations/run` | [interaction-knowledge.spec.ts](../tests/interaction-knowledge.spec.ts)、[interaction-sandbox-isolation.spec.ts](../tests/interaction-sandbox-isolation.spec.ts)、[operations.spec.ts](../tests/operations.spec.ts) |
| 配置 | `POST /evaluations/rehearse` | [regression-flow.spec.ts](../tests/regression-flow.spec.ts) |
| 配置 | `POST /evaluations/collect` | [regression-flow.spec.ts](../tests/regression-flow.spec.ts) |
| 配置 | `POST /evaluations/branch` | [branch-replay.spec.ts](../tests/branch-replay.spec.ts) |
| 配置 | `POST /preview` | [intent-sequence.spec.ts](../tests/intent-sequence.spec.ts)、[operations.spec.ts](../tests/operations.spec.ts)、[studio.spec.ts](../tests/studio.spec.ts) |
| 配置 | `POST /rules/priority/apply` | [intent-priority.spec.ts](../tests/intent-priority.spec.ts) |
| 配置 | `POST /rules/priority/preview` | [discovery-corrections.spec.ts](../tests/discovery-corrections.spec.ts)、[intent-priority.spec.ts](../tests/intent-priority.spec.ts) |
| 配置 | `POST /policy` | [interaction-config-revision.spec.ts](../tests/interaction-config-revision.spec.ts)、[studio.spec.ts](../tests/studio.spec.ts) |
| 配置 | `POST /versions` | [studio.spec.ts](../tests/studio.spec.ts) |
| 配置 | `POST /versions/:id/rollback` | [release.spec.ts](../tests/release.spec.ts)、[studio.spec.ts](../tests/studio.spec.ts) |
| 配置 | `DELETE /agents/:id` | [ui-operations-chain.spec.ts](../tests/ui-operations-chain.spec.ts) |
| 配置 | `DELETE /rules/:id` | [studio.spec.ts](../tests/studio.spec.ts) |
| 配置 | `DELETE /flows/:id` | [ui-operations-chain.spec.ts](../tests/ui-operations-chain.spec.ts) |
| 配置 | `DELETE /connections/:id` | [connections.spec.ts](../tests/connections.spec.ts) |
| 配置 | `DELETE /capabilities/:id` | [studio.spec.ts](../tests/studio.spec.ts) |
| 配置 | `DELETE /evaluations/:id` | [operations.spec.ts](../tests/operations.spec.ts) |
| 卡片 | `POST /cards` | [cards.spec.ts](../tests/cards.spec.ts) |
| 卡片 | `POST /cards/:id/publish` | [cards.spec.ts](../tests/cards.spec.ts) |
| 卡片 | `POST /cards/:id/unpublish` | [cards.spec.ts](../tests/cards.spec.ts) |
| 卡片 | `DELETE /cards/:id` | [cards.spec.ts](../tests/cards.spec.ts) |
| 知识 | `GET /knowledge` | [ui-graph-chain.spec.ts](../tests/ui-graph-chain.spec.ts)、[ui-knowledge-chain.spec.ts](../tests/ui-knowledge-chain.spec.ts)、[copy-recovery.spec.ts](../tests/copy-recovery.spec.ts) |
| 知识 | `GET /knowledge/review-document` | [evidence-doc-checks.spec.ts](../tests/evidence-doc-checks.spec.ts)、[evidence-doc-ui.spec.ts](../tests/evidence-doc-ui.spec.ts) |
| 知识 | `POST /knowledge/search` | [ui-knowledge-chain.spec.ts](../tests/ui-knowledge-chain.spec.ts)、[interaction-knowledge.spec.ts](../tests/interaction-knowledge.spec.ts)、[knowledge-freshness.spec.ts](../tests/knowledge-freshness.spec.ts) |
| 知识 | `POST /knowledge/import` | [knowledge-review.spec.ts](../tests/knowledge-review.spec.ts) |
| 知识 | `POST /knowledge/pull` | [ui-knowledge-chain.spec.ts](../tests/ui-knowledge-chain.spec.ts) |
| 知识 | `POST /knowledge/token` | [ui-knowledge-chain.spec.ts](../tests/ui-knowledge-chain.spec.ts) |
| 知识 | `DELETE /knowledge/token` | [ui-knowledge-chain.spec.ts](../tests/ui-knowledge-chain.spec.ts) |
| 知识星图 | `GET /knowledge/ontology` | [ui-graph-chain.spec.ts](../tests/ui-graph-chain.spec.ts)、[evidence-doc-checks.spec.ts](../tests/evidence-doc-checks.spec.ts)、[evidence-doc-ui.spec.ts](../tests/evidence-doc-ui.spec.ts) |
| 知识星图 | `POST /knowledge/ontology/tags` | [rule-cases.spec.ts](../tests/rule-cases.spec.ts) |
| 知识星图 | `DELETE /knowledge/ontology/tags/:id` | [rule-cases.spec.ts](../tests/rule-cases.spec.ts) |
| 知识星图 | `POST /knowledge/ontology/nodes` | [ui-graph-chain.spec.ts](../tests/ui-graph-chain.spec.ts)、[ontology.spec.ts](../tests/ontology.spec.ts) |
| 知识星图 | `PUT /knowledge/ontology/nodes/:id` | [ui-graph-chain.spec.ts](../tests/ui-graph-chain.spec.ts)、[ontology.spec.ts](../tests/ontology.spec.ts) |
| 知识星图 | `DELETE /knowledge/ontology/nodes/:id` | [ui-graph-chain.spec.ts](../tests/ui-graph-chain.spec.ts)、[ontology.spec.ts](../tests/ontology.spec.ts) |
| 知识星图 | `POST /knowledge/ontology/edges` | [ui-graph-chain.spec.ts](../tests/ui-graph-chain.spec.ts)、[ontology.spec.ts](../tests/ontology.spec.ts) |
| 知识星图 | `PUT /knowledge/ontology/edges/:id` | [ui-graph-chain.spec.ts](../tests/ui-graph-chain.spec.ts)、[ontology.spec.ts](../tests/ontology.spec.ts) |
| 知识星图 | `DELETE /knowledge/ontology/edges/:id` | [ui-graph-chain.spec.ts](../tests/ui-graph-chain.spec.ts)、[ontology.spec.ts](../tests/ontology.spec.ts) |
| 知识 | `PUT /knowledge/tenant/documents/:id` | [knowledge-differences.spec.ts](../tests/knowledge-differences.spec.ts)、[knowledge-freshness.spec.ts](../tests/knowledge-freshness.spec.ts)、[knowledge-pause.spec.ts](../tests/knowledge-pause.spec.ts) |
| 知识 | `POST /knowledge/tenant/documents/:id/withdraw` | [workbench.spec.ts](../tests/workbench.spec.ts) |
| 知识 | `POST /knowledge/tenant/publish` | [knowledge-pause.spec.ts](../tests/knowledge-pause.spec.ts)、[knowledge-review.spec.ts](../tests/knowledge-review.spec.ts) |
| 知识 | `POST /knowledge/tenant/documents/:id/verify` | [knowledge-freshness.spec.ts](../tests/knowledge-freshness.spec.ts)、[knowledge-pause.spec.ts](../tests/knowledge-pause.spec.ts) |
| 知识 | `DELETE /knowledge/tenant/documents/:id` | [ui-knowledge-chain.spec.ts](../tests/ui-knowledge-chain.spec.ts) |
| 知识 | `PUT /knowledge/platform/documents/:id` | [ui-knowledge-chain.spec.ts](../tests/ui-knowledge-chain.spec.ts)、[knowledge-hit-links.spec.ts](../tests/knowledge-hit-links.spec.ts) |
| 知识 | `POST /knowledge/platform/documents/:id/withdraw` | [ui-knowledge-chain.spec.ts](../tests/ui-knowledge-chain.spec.ts) |
| 知识 | `POST /knowledge/platform/publish` | [ui-knowledge-chain.spec.ts](../tests/ui-knowledge-chain.spec.ts) |
| 知识 | `POST /knowledge/platform/documents/:id/verify` | [knowledge-platform-verify.spec.ts](../tests/knowledge-platform-verify.spec.ts) |
| 知识 | `DELETE /knowledge/platform/documents/:id` | [ui-knowledge-chain.spec.ts](../tests/ui-knowledge-chain.spec.ts) |
| 调优 | `POST /badcases` | [badcases.spec.ts](../tests/badcases.spec.ts)、[challenge-review.spec.ts](../tests/challenge-review.spec.ts)、[turn-review.spec.ts](../tests/turn-review.spec.ts) |
| 调优 | `POST /badcases/:id` | [badcases.spec.ts](../tests/badcases.spec.ts)、[experiment-loop.spec.ts](../tests/experiment-loop.spec.ts) |
| 调优 | `POST /badcases/:id/promote` | [badcases.spec.ts](../tests/badcases.spec.ts) |
| 调优 | `POST /badcases/:id/retest` | [badcases.spec.ts](../tests/badcases.spec.ts)、[experiment-loop.spec.ts](../tests/experiment-loop.spec.ts)、[turn-review.spec.ts](../tests/turn-review.spec.ts) |
| 调优 | `POST /quality/review` | [turn-review.spec.ts](../tests/turn-review.spec.ts) |
| 调优 | `POST /quality/compare` | [experiment-loop.spec.ts](../tests/experiment-loop.spec.ts)、[policy-comparison.spec.ts](../tests/policy-comparison.spec.ts)、[release.spec.ts](../tests/release.spec.ts) |
| 调优 | `POST /quality/apply` | [policy-comparison.spec.ts](../tests/policy-comparison.spec.ts) |
| 调优 | `POST /quality/prompts/:id/draft` | [prompt-studio.spec.ts](../tests/prompt-studio.spec.ts)、[workspace-menu.spec.ts](../tests/workspace-menu.spec.ts) |
| 调优 | `POST /quality/prompts/:id/publish` | [interaction-config-revision.spec.ts](../tests/interaction-config-revision.spec.ts)、[prompt-studio.spec.ts](../tests/prompt-studio.spec.ts) |
| 调优 | `POST /quality/prompts/:id/preview` | [interaction-config-revision.spec.ts](../tests/interaction-config-revision.spec.ts)、[prompt-studio.spec.ts](../tests/prompt-studio.spec.ts)、[rule-cases.spec.ts](../tests/rule-cases.spec.ts) |
| 调优 | `POST /quality/automation` | [experiment-loop.spec.ts](../tests/experiment-loop.spec.ts) |
| 调优 | `POST /quality/automation/preview` | [experiment-loop.spec.ts](../tests/experiment-loop.spec.ts) |
| 调优 | `POST /quality/automation/run` | [experiment-loop.spec.ts](../tests/experiment-loop.spec.ts) |
| 调优 | `POST /quality/discovery/settings` | [discovery-library.spec.ts](../tests/discovery-library.spec.ts)、[intent-discovery.spec.ts](../tests/intent-discovery.spec.ts) |
| 调优 | `POST /quality/discovery/run` | [discovery-corrections.spec.ts](../tests/discovery-corrections.spec.ts)、[discovery-library.spec.ts](../tests/discovery-library.spec.ts)、[intent-discovery.spec.ts](../tests/intent-discovery.spec.ts) |
| 调优 | `POST /quality/discovery/review` | [discovery-corrections.spec.ts](../tests/discovery-corrections.spec.ts)、[discovery-library.spec.ts](../tests/discovery-library.spec.ts)、[intent-discovery.spec.ts](../tests/intent-discovery.spec.ts) |
| 调优 | `POST /quality/discovery/replay` | [discovery-corrections.spec.ts](../tests/discovery-corrections.spec.ts)、[discovery-library.spec.ts](../tests/discovery-library.spec.ts) |
| 调优 | `GET /quality/reports` | [copilot.spec.ts](../tests/copilot.spec.ts)、[date-fields.spec.ts](../tests/date-fields.spec.ts)、[experiment-loop.spec.ts](../tests/experiment-loop.spec.ts) |
| 调优 | `GET /quality/reports/:id` | [experiment-loop.spec.ts](../tests/experiment-loop.spec.ts)、[release-continuity.spec.ts](../tests/release-continuity.spec.ts)、[release.spec.ts](../tests/release.spec.ts) |
| 调优 | `GET /quality/prompts/:id` | [interaction-config-revision.spec.ts](../tests/interaction-config-revision.spec.ts)、[prompt-studio.spec.ts](../tests/prompt-studio.spec.ts)、[rule-cases.spec.ts](../tests/rule-cases.spec.ts) |
| 调优 | `GET /quality/automation` | [copilot.spec.ts](../tests/copilot.spec.ts)、[experiment-loop.spec.ts](../tests/experiment-loop.spec.ts) |
| 调优 | `GET /quality/discovery` | [discovery-corrections.spec.ts](../tests/discovery-corrections.spec.ts)、[discovery-library.spec.ts](../tests/discovery-library.spec.ts)、[intent-discovery.spec.ts](../tests/intent-discovery.spec.ts) |
| 挑战 | `POST /challenges` | [challenge-review.spec.ts](../tests/challenge-review.spec.ts)、[mission-dispatch.spec.ts](../tests/mission-dispatch.spec.ts) |
| 挑战 | `POST /challenges/:id/vote` | [annotation-stats.spec.ts](../tests/annotation-stats.spec.ts)、[challenge-review.spec.ts](../tests/challenge-review.spec.ts)、[mission-dispatch.spec.ts](../tests/mission-dispatch.spec.ts) |
| 挑战 | `POST /challenges/:id/resolve` | [challenge-review.spec.ts](../tests/challenge-review.spec.ts) |
| 挑战 | `POST /challenges/:id/reassign` | [challenge-lifecycle.spec.ts](../tests/challenge-lifecycle.spec.ts) |
| 挑战 | `POST /challenges/:id/close` | [challenge-lifecycle.spec.ts](../tests/challenge-lifecycle.spec.ts) |
| 训练标注 | `GET /training` | [training-links.spec.ts](../tests/training-links.spec.ts)、[training-return.spec.ts](../tests/training-return.spec.ts)、[training.spec.ts](../tests/training.spec.ts) |
| 训练标注 | `GET /training/:id` | [training-links.spec.ts](../tests/training-links.spec.ts)、[training.spec.ts](../tests/training.spec.ts) |
| 训练标注 | `POST /training` | [training-links.spec.ts](../tests/training-links.spec.ts)、[training-return.spec.ts](../tests/training-return.spec.ts)、[training.spec.ts](../tests/training.spec.ts) |
| 训练标注 | `POST /training/remove` | [training.spec.ts](../tests/training.spec.ts) |
| 训练标注 | `POST /training/export` | [training-links.spec.ts](../tests/training-links.spec.ts)、[training-return.spec.ts](../tests/training-return.spec.ts)、[training.spec.ts](../tests/training.spec.ts) |
| 训练标注 | `POST /training/sample` | [training-links.spec.ts](../tests/training-links.spec.ts) |
| 挑战 | `GET /challenges` | [ui-commit-chain.spec.ts](../tests/ui-commit-chain.spec.ts)、[ui-conversation-chain.spec.ts](../tests/ui-conversation-chain.spec.ts)、[ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts) |
| 挑战 | `GET /challenges/stats` | [annotation-stats.spec.ts](../tests/annotation-stats.spec.ts)、[date-fields.spec.ts](../tests/date-fields.spec.ts)、[workspace-menu.spec.ts](../tests/workspace-menu.spec.ts) |
| 挑战 | `GET /challenges/:id` | [annotation-stats.spec.ts](../tests/annotation-stats.spec.ts)、[challenge-lifecycle.spec.ts](../tests/challenge-lifecycle.spec.ts)、[challenge-review.spec.ts](../tests/challenge-review.spec.ts) |
| 策略上线 | `POST /quality/release/config` | [copilot-local.spec.ts](../tests/copilot-local.spec.ts)、[interruption-policy.spec.ts](../tests/interruption-policy.spec.ts)、[release.spec.ts](../tests/release.spec.ts) |
| 策略上线 | `POST /quality/release/guide` | [strategy-guide.spec.ts](../tests/strategy-guide.spec.ts) |
| 策略上线 | `POST /quality/release/check` | [release-continuity.spec.ts](../tests/release-continuity.spec.ts)、[release.spec.ts](../tests/release.spec.ts) |
| 策略上线 | `POST /quality/release/submit` | [release-continuity.spec.ts](../tests/release-continuity.spec.ts)、[release.spec.ts](../tests/release.spec.ts) |
| 策略上线 | `POST /quality/release/approve` | [release.spec.ts](../tests/release.spec.ts) |
| 策略上线 | `POST /quality/release/reject` | [release.spec.ts](../tests/release.spec.ts) |
| 策略上线 | `POST /quality/release/cancel` | [release.spec.ts](../tests/release.spec.ts) |
| 策略上线 | `POST /quality/release/publish` | [release-continuity.spec.ts](../tests/release-continuity.spec.ts)、[release.spec.ts](../tests/release.spec.ts) |
| 策略上线 | `POST /quality/release/verify` | [release.spec.ts](../tests/release.spec.ts) |
| 卡片通知 | `GET /challenges/delivery` | [ui-notification-chain.spec.ts](../tests/ui-notification-chain.spec.ts)、[challenge-review.spec.ts](../tests/challenge-review.spec.ts)、[compare-attention.spec.ts](../tests/compare-attention.spec.ts) |
| 卡片通知 | `POST /challenges/delivery/save` | [ui-notification-chain.spec.ts](../tests/ui-notification-chain.spec.ts)、[mission-delivery.spec.ts](../tests/mission-delivery.spec.ts) |
| 卡片通知 | `POST /challenges/delivery/delete` | [ui-notification-chain.spec.ts](../tests/ui-notification-chain.spec.ts)、[mission-delivery.spec.ts](../tests/mission-delivery.spec.ts) |
| 卡片通知 | `POST /challenges/delivery/test` | [ui-notification-chain.spec.ts](../tests/ui-notification-chain.spec.ts) |
| 卡片通知 | `POST /challenges/delivery/retry` | [ui-notification-chain.spec.ts](../tests/ui-notification-chain.spec.ts) |
| 评测 | `GET /evidence` | [ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts)、[ui-preference-chain.spec.ts](../tests/ui-preference-chain.spec.ts)、[copy-recovery.spec.ts](../tests/copy-recovery.spec.ts) |
| 评测 | `GET /evidence/report` | [ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts)、[ui-preference-chain.spec.ts](../tests/ui-preference-chain.spec.ts)、[evidence-alias-ui.spec.ts](../tests/evidence-alias-ui.spec.ts) |
| 评测 | `GET /evidence/ontology` | [evidence-alias-ui.spec.ts](../tests/evidence-alias-ui.spec.ts)、[evidence-case-queue.spec.ts](../tests/evidence-case-queue.spec.ts)、[evidence-case-review.spec.ts](../tests/evidence-case-review.spec.ts) |
| 评测 | `GET /evidence/ontology/links` | [evidence-doc-checks.spec.ts](../tests/evidence-doc-checks.spec.ts)、[evidence-doc-ui.spec.ts](../tests/evidence-doc-ui.spec.ts)、[evidence-ontology-links.spec.ts](../tests/evidence-ontology-links.spec.ts) |
| 评测 | `GET /evidence/ontology/trace` | [evidence-alias-ui.spec.ts](../tests/evidence-alias-ui.spec.ts)、[evidence-case-queue.spec.ts](../tests/evidence-case-queue.spec.ts)、[evidence-case-review.spec.ts](../tests/evidence-case-review.spec.ts) |
| 评测 | `GET /evidence/ontology/sample` | [evidence-alias-ui.spec.ts](../tests/evidence-alias-ui.spec.ts)、[evidence-case-queue.spec.ts](../tests/evidence-case-queue.spec.ts)、[evidence-case-review.spec.ts](../tests/evidence-case-review.spec.ts) |
| 评测 | `GET /evidence/rules` | [ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts)、[ui-preference-chain.spec.ts](../tests/ui-preference-chain.spec.ts)、[copy-recovery.spec.ts](../tests/copy-recovery.spec.ts) |
| 评测 | `GET /evidence/reviews` | [ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts)、[evidence-alias-ui.spec.ts](../tests/evidence-alias-ui.spec.ts)、[evidence-case-queue.spec.ts](../tests/evidence-case-queue.spec.ts) |
| 评测 | `POST /evidence/fetch` | [evidence-fetch.spec.ts](../tests/evidence-fetch.spec.ts) |
| 评测 | `POST /evidence/preview` | [ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts)、[ui-preference-chain.spec.ts](../tests/ui-preference-chain.spec.ts)、[evidence-fetch.spec.ts](../tests/evidence-fetch.spec.ts) |
| 评测 | `POST /evidence/import` | [ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts)、[ui-preference-chain.spec.ts](../tests/ui-preference-chain.spec.ts)、[evidence-audio.spec.ts](../tests/evidence-audio.spec.ts) |
| 评测 | `POST /evidence/ontology` | [evidence-alias-ui.spec.ts](../tests/evidence-alias-ui.spec.ts)、[evidence-case-queue.spec.ts](../tests/evidence-case-queue.spec.ts)、[evidence-case-review.spec.ts](../tests/evidence-case-review.spec.ts) |
| 评测 | `POST /evidence/remove` | [evidence-report.spec.ts](../tests/evidence-report.spec.ts) |
| 评测 | `POST /evidence/sessions` | [ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts)、[evidence-report.spec.ts](../tests/evidence-report.spec.ts)、[evidence-sandbox.spec.ts](../tests/evidence-sandbox.spec.ts) |
| 评测 | `POST /evidence/key` | [evidence-report.spec.ts](../tests/evidence-report.spec.ts) |
| 评测 | `POST /evidence/link` | [evidence-report.spec.ts](../tests/evidence-report.spec.ts) |
| 评测 | `POST /evidence/scan` | [evidence-report.spec.ts](../tests/evidence-report.spec.ts) |
| 评测 | `POST /evidence/assist` | [evidence-import.spec.ts](../tests/evidence-import.spec.ts) |
| 评测 | `POST /evidence/profiles` | [evidence-import.spec.ts](../tests/evidence-import.spec.ts) |
| 评测 | `POST /evidence/rules/publish` | [ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts)、[ui-preference-chain.spec.ts](../tests/ui-preference-chain.spec.ts)、[evidence-labels.spec.ts](../tests/evidence-labels.spec.ts) |
| 评测 | `POST /evidence/rules/record` | [ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts)、[evidence-rules.spec.ts](../tests/evidence-rules.spec.ts) |
| 评测 | `POST /evidence/reviews/preview` | [ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts)、[evidence-doc-checks.spec.ts](../tests/evidence-doc-checks.spec.ts)、[evidence-labels.spec.ts](../tests/evidence-labels.spec.ts) |
| 评测 | `POST /evidence/reviews/run` | [ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts)、[evidence-doc-checks.spec.ts](../tests/evidence-doc-checks.spec.ts)、[evidence-labels.spec.ts](../tests/evidence-labels.spec.ts) |
| 评测 | `POST /evidence/reviews/override` | [ui-evaluation-chain.spec.ts](../tests/ui-evaluation-chain.spec.ts)、[evidence-labels.spec.ts](../tests/evidence-labels.spec.ts) |
| 评测 | `DELETE /evidence/profiles/:id` | [evidence-import.spec.ts](../tests/evidence-import.spec.ts) |
| 偏好评测 | `POST /evidence/preference` | [ui-preference-chain.spec.ts](../tests/ui-preference-chain.spec.ts)、[preference.spec.ts](../tests/preference.spec.ts)、[training-links.spec.ts](../tests/training-links.spec.ts) |
| 偏好评测 | `POST /evidence/preference/vote` | [ui-preference-chain.spec.ts](../tests/ui-preference-chain.spec.ts)、[preference.spec.ts](../tests/preference.spec.ts) |
| 偏好评测 | `POST /evidence/preference/train` | [ui-preference-chain.spec.ts](../tests/ui-preference-chain.spec.ts)、[preference.spec.ts](../tests/preference.spec.ts) |
| 偏好评测 | `POST /evidence/preference/release` | [ui-preference-chain.spec.ts](../tests/ui-preference-chain.spec.ts)、[preference.spec.ts](../tests/preference.spec.ts) |
