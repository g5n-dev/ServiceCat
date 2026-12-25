import { badge, box, icon, line, mid, muted, teal, blue, txt } from './art.mjs'

// Keep this figure legible when a repository app fits the whole drawing
// inside a phone. The WASM processor is nested inside its actual host.
export function runtime(lang) {
  const t = (zh, en, ja) => ({ zh, en, ja })[lang]
  const title = t('一轮对话的运行时', 'Conversation runtime', '対話の実行環境')
  const desc = t(
    'Node.js 承载租户会话和业务编排，进程内的 Rust 话轮引擎控制终端语音。独立 Rust 进程按需处理本机音频。工作区连接数据、知识、模型和工具。',
    'Node.js owns the session and business workflow. Rust compiled to WebAssembly controls endpoint turns in that process. Local audio uses a separate Rust service when needed.',
    'Node.js が会話と業務を管理し、プロセス内の Rust エンジンが端末のターンを制御する。ローカル音声処理は別の Rust サービスで行う。',
  )
  const body = [
    box(20, 121, 560, 104, 'white', '#bfdae2'),
    badge(65, 173, 'chat'),
    txt(108, 163, t('对话入口', 'Interfaces', '対話の入口'), 27, 700, teal),
    txt(
      108,
      200,
      t('客户与坐席页面、语音终端', 'Web clients and voice endpoints', '顧客・担当者の画面と音声端末'),
      23,
      500,
      muted,
    ),
    line('M278 227v36', teal),
    line('M322 263v-36', teal),
    box(20, 266, 560, 383, 'url(#night)', 'none', 22),
    icon(60, 314, 'fork', '#85f7d9', 35),
    txt(96, 323, t('租户运行时', 'Tenant runtime', 'テナントの実行環境'), 29, 700, '#fff'),
    txt(551, 322, 'Node.js', 24, 650, '#a5f3e6', 'end'),
    txt(
      52,
      370,
      t(
        '会话、鉴权、意图与任务调度',
        'Sessions, access, intent and tasks',
        '会話・認証・意図判定・タスク管理',
      ),
      24,
      500,
      '#eef9ff',
    ),
    txt(
      52,
      408,
      t(
        '模型连接、工具调用与播放队列',
        'Model connections, tools and playback',
        'モデル接続・ツール実行・再生キュー',
      ),
      24,
      500,
      '#eef9ff',
    ),
    box(41, 438, 518, 188, '#d7f9ed', '#95dbc7', 15),
    icon(77, 479, 'chip', teal, 32),
    txt(108, 488, t('Rust 话轮控制引擎', 'Rust turn engine', 'Rust ターン制御'), 27, 700, teal),
    txt(533, 487, 'WASM', 22, 700, teal, 'end'),
    txt(
      64,
      535,
      t(
        '在 Node.js 进程内处理终端控制帧',
        'In-process endpoint control frames',
        '同一プロセスで端末の制御フレームを処理',
      ),
      23,
      500,
    ),
    txt(
      64,
      573,
      t(
        '话段状态迁移、请求准入与打断决策',
        'Turn state, admission and interruption',
        '状態遷移・受付判定・割り込み制御',
      ),
      23,
      500,
    ),
    line('M65 598h466', '#9ad3c4', false, false),
    line('M300 651v39', teal),
    mid(410, 678, t('按需调用', 'On demand', '必要時のみ'), 22, 600, teal),
    box(20, 693, 560, 300, 'white', '#c7dbe8'),
    badge(65, 755, 'sound', blue),
    txt(
      108,
      745,
      t('本机 Rust 音频服务', 'Local Rust audio service', 'ローカル Rust 音声サービス'),
      25,
      700,
      blue,
    ),
    txt(
      108,
      782,
      t(
        '独立进程 · 分段、识别与合成',
        'Separate process · VAD, ASR, TTS',
        '別プロセスで区間検出・認識・合成',
      ),
      23,
      500,
      muted,
    ),
    line('M42 805H558', '#d5e3ed', false, false),
    badge(65, 851, 'book', blue),
    txt(
      108,
      842,
      t('知识、模型与业务工具', 'Knowledge, models and tools', 'ナレッジ・モデル・業務ツール'),
      25,
      700,
      blue,
    ),
    txt(
      108,
      878,
      t('检索与推理 · HTTP、MCP、A2A', 'Retrieval · HTTP, MCP, A2A', '検索と推論 · HTTP、MCP、A2A'),
      23,
      500,
      muted,
    ),
    line('M42 903H558', '#d5e3ed', false, false),
    badge(65, 947, 'data', blue),
    txt(108, 958, t('工作区数据', 'Workspace data', 'ワークスペースのデータ'), 25, 700, blue),
    txt(551, 957, 'SQLite', 23, 650, muted, 'end'),
  ].join('\n')
  return { title, desc, section: 'RUNTIME', lang, width: 600, height: 1016, body }
}
