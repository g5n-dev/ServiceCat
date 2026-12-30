import { badge, box, icon, line, mid, muted, teal, blue, gold, txt } from './art.mjs'
function card(x, y, w, symbol, name, detail, c = teal) {
  return (
    box(x, y, w, 96, 'white', '#cadae6') +
    badge(x + 40, y + 48, symbol, c) +
    txt(x + 78, y + 40, name, 22, 700, c) +
    txt(x + 78, y + 72, detail, 18, 500, muted)
  )
}
function band(y, symbol, name, detail) {
  return (
    box(34, y, 1032, 96, 'url(#night)') +
    icon(81, y + 48, symbol, '#80f8d6', 35) +
    txt(123, y + 42, name, 24, 700, 'white') +
    txt(123, y + 74, detail, 19, 500, '#d3edf8')
  )
}
export function approval() {
  return {
    title: '撤单任务的审批与回执',
    section: 'TASKS   /   APPROVAL',
    art: 'review',
    height: 795,
    desc: '先核对订单，满足条件才申请审批。批准后重验并执行。收到有效端侧回执只复核原操作。取消或回执异常会停止依赖该操作的后继。',
    body: [
      card(34, 150, 293, 'search', '核对订单', '查询订单和发货状态'),
      line('M330 198h49', teal),
      box(382, 150, 331, 96, 'url(#night)'),
      mid(548, 190, '是否符合撤单条件？', 22, 700, 'white'),
      mid(548, 221, '尚未发货且符合业务规则', 18, 500, '#d3edf8'),
      line('M715 198h68', muted),
      mid(749, 183, '否', 18, 600, muted),
      card(786, 150, 280, 'chat', '告知当前状态', '结束本次请求', muted),
      line('M548 247v62', teal),
      txt(562, 286, '是', 18, 700, teal),
      card(382, 312, 331, 'clock', '等待人工审批', '操作尚未派发', gold),
      line('M382 356H197q-12 0-12 12v129', teal),
      mid(275, 340, '批准', 19, 700, teal),
      line('M714 356h198q12 0 12 12v129', blue),
      mid(890, 340, '收到有效端侧回执', 18, 700, blue),
      line('M548 409V497', gold),
      txt(564, 458, '取消', 19, 700, gold),
      card(34, 500, 302, 'tasks', '重新校验并执行', '仅在条件仍成立时执行'),
      card(392, 500, 311, 'stop', '停止相关后继', '只影响依赖此操作的任务', gold),
      card(759, 500, 307, 'lock', '锁住原操作', '复核回执，防止重复派发', blue),
      line('M911 598v28q0 10-10 10H558q-10 0-10-10v-26', gold),
      mid(727, 626, '异常', 18, 700, gold),
      line('M185 598V669', teal),
      txt(199, 643, '完成', 19, 700, teal),
      line('M962 598V669', blue),
      txt(974, 643, '认可', 19, 700, blue),
      band(
        672,
        'fork',
        '检查后继任务的其他前置条件',
        '依赖全部满足后再继续。已由端侧执行的操作不会自动重发或撤回。',
      ),
    ].join('\n'),
  }
}
export function topology() {
  return {
    title: '从访问入口到租户服务',
    section: 'DEPLOYMENT   /   ACCESS',
    height: 846,
    desc: '员工和客户经 Node 服务选择租户并校验身份，设备使用独立鉴权。工作台调度意图与任务，按角色和个人范围返回结果。浏览器语音经 Node 转交 Rust 分段。',
    body: [
      card(34, 148, 326, 'browser', '员工工作台', '/studio  ·  登录与角色'),
      card(387, 148, 326, 'chat', '客户入口', '/chat  ·  个人会话'),
      card(740, 148, 326, 'device', '语音终端', 'WSS  ·  设备令牌与绑定', blue),
      ...[197, 550, 903].map((x, i) => line(`M${x} 246v47`, i === 2 ? blue : teal)),
      band(
        296,
        'lock',
        'Node.js 工作台服务    /    默认端口 4318',
        '网页按访问路径选择租户，检查登录与角色。终端按设备绑定校验租户、智能体与通话。',
      ),
      line('M382 393v56', teal),
      txt(399, 431, '会话输入与业务事件', 18, 600, teal),
      line('M905 393v56', blue),
      mid(793, 431, '浏览器 PCM', 18, 600, blue),
      card(
        34,
        452,
        613,
        'fork',
        '工作区运行时 · Node.js 与 Rust/WASM',
        '宿主编排会话和任务，进程内 Rust 引擎控制终端话轮',
      ),
      card(685, 452, 381, 'sound', '本机 Rust 进程 · 4321', '分段，按需用 Whisper 与系统合成', blue),
      line('M340 550v14q0 12-12 12H201q-12 0-12 12v14', teal),
      line('M340 550v14q0 12 12 12H889q12 0 12 12v14', teal),
      line('M550 576v26', teal),
      card(34, 605, 314, 'data', '租户数据', 'SQLite、凭证与会话'),
      card(370, 605, 355, 'book', '知识与模型', '已发布知识、Ollama 与兼容 API'),
      card(747, 605, 319, 'tasks', '业务工具', '内置、HTTP、MCP、A2A'),
      box(34, 735, 1032, 78, '#e0f3ef'),
      icon(79, 774, 'turn', teal, 29),
      txt(113, 782, '网页回传', 21, 700, teal),
      txt(242, 782, '员工按角色接收 SSE 事件，客户只接收本人的消息和公开结果卡片。', 20, 500),
    ].join('\n'),
  }
}
export function loop() {
  return {
    title: '从客户输入到分支复测',
    section: 'WORKSPACE   /   TURN LIFECYCLE',
    art: 'review',
    height: 1114,
    desc: '文字、浏览器确认的转写和终端业务终稿进入工作区。输入与预取需要复核，缺参或歧义先澄清。工具依据依赖和审批执行。获准原声可直接播放。轮次支持隔离续聊、标注和评测。',
    body: [
      card(34, 149, 420, 'browser', '文字与浏览器语音', '文字消息或已确认的语音输入'),
      card(499, 149, 567, 'device', '协议终端  ·  WSS', '通话鉴权与分段，按绑定选级联或端到端', blue),
      line('M244 247v77', teal),
      line('M666 247v77', blue),
      txt(679, 286, '主转写或受控终稿', 18, 700, blue),
      line('M1031 248V800q0 13-13 13h-29', blue),
      mid(980, 281, '获准原声', 18, 600, blue),
      box(77, 327, 536, 98, 'url(#night)'),
      icon(121, 376, 'chat', '#94f9d7', 32),
      txt(158, 367, '正式输入', 23, 700, 'white'),
      txt(158, 399, '检查转写证据、意图与槽位', 19, 500, '#e2f6ff'),
      card(683, 328, 304, 'data', '只读预取', '临时识别且候选合规', gold),
      line('M681 377H617', gold, true),
      mid(649, 359, '复核', 17, 700, gold),
      line('M346 426v68', teal),
      txt(361, 470, '意图明确且已授权', 18, 700, teal),
      line('M578 427v19q0 10 10 10h241q10 0 10 10v27', muted),
      mid(740, 444, '证据不足、缺参或偏题', 18, 600, muted),
      card(77, 497, 536, 'tasks', '检查依赖与审批', '需要工具时，正式调用或在沙盒中模拟'),
      card(679, 497, 308, 'chat', '澄清或引导', '保留原待办并追问', muted),
      line('M346 595v51', teal),
      txt(360, 631, '工具结果', 18, 700, teal),
      line('M174 427v28q0 11-11 11H63q-11 0-11 11v209q0 11 11 11h11', teal),
      txt(71, 456, '无需工具', 18, 700, teal),
      line('M833 595v51', muted),
      box(77, 649, 910, 96, '#e2f6f1'),
      icon(120, 697, 'layers', teal, 29),
      txt(159, 689, '工作区汇合回复', 22, 700, teal),
      txt(159, 721, '网页返回文字与结果卡片。终端的回复文本进入通话队列，出队时再合成。', 19, 500),
      line('M830 746v36', teal),
      card(679, 785, 308, 'play', '通话播放', '单一播放队列与回执', blue),
      line('M676 833h-60', blue),
      line('M346 746v36', teal),
      card(77, 785, 536, 'scope', '轮次与事件', '关联输入、预取、工具、审批、回复与播放记录'),
      line('M345 882v51', teal),
      card(77, 936, 536, 'loop', '轮次观测、标注与分支续聊', '从选中轮次注入沙盒状态，隔离新输入'),
      line('M615 984h61', teal),
      card(679, 936, 308, 'check', '案例复测与评测', '复核策略后发布', teal),
      line('M194 1034v25q0 12-12 12H31q-12 0-12-12V387q0-12 12-12h43', blue, true),
      txt(214, 1077, '仅分支输入回到工作区，不复制待执行任务或重拨通话。', 18, 600, blue),
    ].join('\n'),
  }
}

export function planning() {
  return {
    title: '规划 Agent 的只读执行链路',
    section: 'PLANNING   /   SERVICECAT',
    art: 'review',
    height: 786,
    desc: '核对目标后拆解子任务，选择查询次序，分批读取并评估工具回执。证据不足时按预算重规划，最终只汇合核实过的结果。',
    body: [
      card(34, 150, 290, 'search', '01　目标理解', '渠道、目标与授权范围'),
      line('M326 198H366', teal),
      card(369, 150, 290, 'layers', '02　任务拆解', '问题、订单与候选任务'),
      line('M661 198H701', teal),
      card(704, 150, 290, 'fork', '03　策略选择', '优先级或树搜索', blue),
      line('M854 248V348', blue),
      txt(870, 307, '分批派发', 18, 600, blue),
      card(704, 351, 290, 'data', '04　工具执行', '订单、物流、知识检索', blue),
      line('M702 399H662', blue),
      card(369, 351, 290, 'check', '05　结果评估', '逐项核验工具回执', gold),
      line('M514 349V311q0-12 12-12h221q12 0 12-12v-38', blue, true),
      mid(633, 286, '继续剩余任务', 18, 600, blue),
      line('M514 449V539', gold),
      txt(530, 501, '证据不足', 18, 600, gold),
      card(369, 542, 290, 'loop', '06　动态重规划', '追加核实或调整次序', gold),
      line('M661 590H1030q12 0 12-12V210q0-12-12-12h-33', gold, true),
      mid(846, 575, '有可用路径且预算充足', 18, 600, gold),
      line('M367 399H327', teal),
      line('M367 590H191q-12 0-12-12V450', muted, true),
      mid(271, 575, '无法继续', 18, 600, muted),
      card(34, 351, 290, 'chat', '07　回复汇合', '去重并标明未核实部分'),
      band(
        668,
        'clock',
        '按话轮回放',
        '运行时配置、批次时间线、候选评分与任务回执均可查看。回放不会重新调用工具。',
      ),
    ].join('\n'),
  }
}
