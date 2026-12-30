# 工作台交互与组件维护

## 从高峰时段定位原话

在[运营概览](dashboard.md#会话趋势和渠道)选择渠道和时段。点「会话与待办」的一条记录，核对客户原话、接待状态和右侧执行链路。浏览器后退会恢复这次访问的筛选。复制链接只带页面和记录定位信息，其他人打开时需自行设置筛选。

![实时会话中的收件箱、原话、物流卡片和执行链路](showcase/workspace-inbox.png)

| 场景 | 操作 | 效果 |
| --- | --- | --- |
| 全局搜索 | `⌘ K` 或 `Ctrl K`，输入关键词后按 `Enter` | 打开第一条匹配记录。可先限定在页面、会话、任务或智能体中查找 |
| 实时会话 | 在输入框外按 `/`，再用 `↑`、`↓` 和 `Enter` | 搜索客户或原话，定位匹配消息 |
| 快捷回复 | 在输入框按 `⌘ /` 或 `Ctrl /` | 方向键选择，`Enter` 插入光标位置或替换选区，`Esc` 取消。插入后仍可编辑 |
| 发送消息 | `Enter` 发送，`Shift Enter` 换行 | 输入法组词时保留候选选择 |
| 桌面分栏 | 拖动分隔线，或聚焦后按 `←`、`→` | 每次 8 像素，按住 `Shift` 每次 32 像素。双击或按 `Enter` 复位 |
| 图表和分段按钮 | `←`、`→`、`Home`、`End` | 移动焦点，按 `Enter` 或空格确认。浏览选项时保留原选择 |
| τ² 榜单 | 按模型名、部署 ID 或供应商搜索，再切换列组 | 对照官方参考与本地适配。列组共用搜索词，表格可以单独滚动 |

首次打开搜索时，即使结果还在加载，也只需按一次 `Enter`。如果在结果出现前改词、切换搜索范围或移开输入焦点，工作台会取消这次跳转。

未发送的会话草稿按会话和发言身份分开。切换会话后可继续输入。草稿保存在当前页面，刷新或退出前请确认是否已发送。

收件箱分别显示「发送中」「送达未确认」和「发送失败」。看到「送达未确认」时，服务端可能已经收到消息。请在原会话保留原文和附件，点「重试发送」。原样重试沿用同一个消息编号，服务端会去重。重新输入相同内容并发送会被视为新消息。

## 调整滑杆

<img src="showcase/slider-tooltip.png" width="343" alt="最低置信度滑杆，手柄上方显示 65%">

鼠标悬停或拖动时，浮签跟随手柄。触摸松开后收起。键盘操作保留原生滑杆的方向键、Home 和 End，按 Esc 收起浮签。滑杆获得焦点且浮签可见时，第一次 Esc 保留弹窗内未确认的修改，第二次才关闭弹窗。禁用状态不显示浮签。

| 设置 | 浮签内容 |
| --- | --- |
| 策略最低置信度、候选策略、A/B 分配比例 | 百分比 |
| 仿真附加执行延迟、声学时长 | ms |
| 打断阈值、样本峰值、续话阈值比例 | RMS 或倍数 |
| 听评播放器增益 | dB |
| 训练标注 | 分数 / 100 或未评分 |
| 会话回放、分支对比 | 步骤 / 总数或实际轮次 |

## 动效与差异高亮

![右上角的运营助手、通知铃铛和带猫耳耳麦的账户头像](showcase/profile-accessory.png)

更换头像挂件或工作台外观后，运行 `npm run screenshots:workspace`。命令重新构建应用，在临时工作区拍摄运营概览、会话、知识星图、多维评分和同一页的头像特写。截图前会检查耳麦已显示、头像已解码，避免把旧构建的头像写回 README。

| 操作 | 可见反馈 | 如何确认结果 |
| --- | --- | --- |
| 用鼠标或 Tab 查看大盘指标 | 数值下方扫光一次 | 数值和单位保持原位，可直接点击下钻 |
| 按下主按钮 | 图标轻摆，粒子向外散开 | 按下只表示接收到操作。请求处理时显示忙碌状态，完成后看回执或错误说明 |
| 核对提示词、会话或分支 | 原文用琥珀色虚线，改后用主题色实线 | 两栏直接对照，多栏以基准列为准。[查看发布前的两处改动](showcase/prompt-feedback.png) |
| 定位消息 | 搜索词加下划线，当前命中短暂高亮 | 高亮淡出后仍能阅读和复制原文 |
| 悬停或聚焦右上角账户 | 猫耳先后轻动，耳麦跟随摆动 | 点击头像打开账户，点击铃铛左侧的星光图标打开运营助手 |

[按钮反馈](../web/useActionFeedback.ts)在工作台挂载一次。粒子层不接收指针事件，动效不改变按钮尺寸，不拦截回车或空格。切换到后台时取消正在播放的按压反馈。系统要求减少动态效果或使用强制颜色时，保留文字、焦点和线型。

[ChangedText](../web/ChangedText.tsx)按用户看到的字符切分文本，组合音标和复合表情保持完整。单次比较最多计算 96,000 个单元，最多标记 32 处修改。大段重写按区块显示，完整原文始终可复制。对比只用于显示，不参与保存或发布。

## 扩展组件

- 在 [theme.css](../web/theme.css) 维护主题色、表面、焦点和动效时长。图表按语义选 [ChartPaint](../web/ChartPaint.tsx) 和 [charts.css](../web/charts.css) 提供的配色。进度条使用 [ShareBar](../web/ShareBar.tsx)，实际数值由旁边的文字表达，超过预算时只有条形长度会封顶。
- 按钮组使用 [ButtonGroup](../web/ButtonGroup.tsx)。每个按钮保留清晰的名称、选中和禁用状态。方向键只在组内作用，不接管输入框或嵌套控件。
- 滑杆使用 [RangeInput](../web/RangeInput.tsx)。调用方负责范围、步长、业务值和本地化的 `aria-valuetext`。浮签与辅助技术读到同一段文本。原生输入处理拖动、键盘与步长。组件只在提示可见时观察定位和滚动。
- [overviewData](../web/overviewData.ts) 负责时间分组与聚合。图、分时表和 CSV 共用同一批数据。[useReport](../web/useReport.ts) 处理访问筛选，个人布局的延迟响应不会覆盖用户刚选的时段。
- [sessionMemory](../web/sessionMemory.ts) 分开发送草稿内容与列表状态的订阅。输入时只更新当前编辑器。草稿有无、发送中或错误状态改变时再通知列表。[workspaceDelta](../web/workspaceDelta.ts) 在没有新事件时复用原数组。
- 会话和语音共用 [SessionInspection](../web/SessionInspection.tsx)。路由入口放在 [workspacePages](../web/workspacePages.ts)。新建、对比、回放等低频操作按需加载。不要让基础控件导入页面、路由或工作区连接。
- 在深色、窄屏和系统“减少动态效果”设置中检查新增控件。颜色以外保留文字、数字、选中标记或焦点轮廓。

## 验证

在项目根目录安装依赖并准备 Chrome 后运行。浏览器测试使用独立临时数据目录。

```sh
npm run verify:architecture
npm run verify:layout
npm run e2e -- tests/range-input.spec.ts tests/workspace-efficiency.spec.ts tests/workspace-lazy.spec.ts tests/session-tree.spec.ts tests/tts-player.spec.ts
npm run e2e -- tests/feedback-motion.spec.ts tests/desk-continuity.spec.ts tests/cat-mark.spec.ts
npm run e2e -- tests/prompt-studio.spec.ts tests/session-compare.spec.ts tests/session-tree.spec.ts
node --import tsx --test tests/text-changes.test.ts
npm run bench:workspace
```

[布局检查](../scripts/verify-layout.ts)会先构建生产包。检查 82 个页面和子页、6 种视口与两套语言及主题组合，共 984 组。它能发现页面错位、越界和控件裁切。还要用实际浏览器检查图例、浮签、焦点恢复和渐变。

[输入基准](../scripts/bench-workspace.ts)用 300 条会话，每条 60 条消息。每个版本运行 3 轮，每轮预热 10 次后采样 60 次。记录派发输入事件到同步布局读取结束的耗时，另计该路由加载的 JS 与 CSS 的 gzip 字节数。测量不含网络往返和屏幕绘制。需要对照时，运行 `npm run bench:workspace -- /path/to/baseline/dist`，两个生产包交替执行。
