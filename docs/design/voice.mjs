import { badge, box, icon, line, mid, muted, teal, blue, gold, txt } from './art.mjs'

// Columns are alternative primary routes. The horizontal handoff carries text,
// never the model's candidate audio. Both output types enter the same queue.
export function pipeline(lang) {
  const t = (zh, en, ja) => ({ zh, en, ja })[lang]
  const title = t('语音终端如何选择回复路径', 'How a voice endpoint replies', '音声端末の応答経路')
  const desc = t(
    '兼容协议的终端上传 PCM，按绑定选择级联或端到端。受控终稿可转到工作区。文本与获准原声共用播放队列。起话和主转写影响播放，授权复核仅用于观测。',
    'A protocol endpoint streams PCM to one primary route. Controlled final transcripts can enter the workspace. Text and approved audio share one playback queue. Onset and primary transcripts control playback. An opt-in transcript comparison is for observation only.',
    '対応端末から届く PCM は設定した一つの経路で処理する。制御対象の確定文はワークスペースに渡せる。テキストと許可された音声は再生キューを共有する。発話開始と主認識結果で再生を制御し、追加の照合は観測に限る。',
  )
  function stage(x, symbol, head, sub) {
    return (
      icon(x, 197, symbol, '#83f6d7', 31) +
      txt(x + 32, 191, head, 22, 700, '#fff') +
      txt(x + 32, 221, sub, 18, 500, '#cee7f4')
    )
  }
  function route(x, c, name, symbol, steps, guide, detail) {
    const left = c === teal
    return (
      box(x, 296, 435, 318, left ? '#e1f6ef' : '#e8edff', left ? '#aadbd0' : '#c3cff7', 22) +
      icon(x + 34, 330, symbol, c, 29) +
      txt(x + 62, 339, name, 25, 700, c) +
      steps
        .map(([heading, detail], i) => {
          const y = 361 + i * 99
          return (
            box(x + 15, y, 405, 78, 'white', 'none', 12) +
            mid(x + 217, y + 31, heading, 22, 700) +
            mid(x + 217, y + 59, detail, 18, 500, muted)
          )
        })
        .join('') +
      line('M' + (x + 217) + ' 440v17', c) +
      line(left ? 'M68 589v-48' : 'M665 589H651q-13 0-13-13V459q0-5 5-5h26v-13', c, true) +
      txt(x + 54, 570, guide, 19, 700, c) +
      txt(x + 54, 596, detail, 17, 500, muted)
    )
  }
  const body = [
    box(34, 148, 1032, 99, 'url(#night)'),
    stage(
      70,
      'device',
      t('协议终端', 'Voice endpoint', '対応端末'),
      t('鉴权与通话状态', 'Auth and call state', '認証と通話状態'),
    ),

    stage(
      422,
      'sound',
      t('PCM 上行', 'PCM upstream', 'PCM 入力'),
      t('起话检测与分段', 'Onset and segmentation', '発話開始と区間検出'),
    ),
    stage(
      792,
      'fork',
      t('主链路二选一', 'One primary route', '主経路を一つ選択'),
      t('按终端绑定选择', 'Per endpoint binding', '端末ごとの設定'),
    ),
    '<path d="M340 197h28m-8-7 8 7-8 7M696 197h28m-8-7 8 7-8 7" stroke="#98dfed" stroke-width="3" fill="none"/>',
    line('M914 247v13q0 10-10 10H263q-12 0-12 12v11', teal),
    line('M914 247v13q0 10-10 10H860q-12 0-12 12v11', blue),
    route(
      34,
      teal,
      t('级联', 'Cascade', 'カスケード'),
      'layers',
      [
        [
          t('工作区 ASR', 'Workspace ASR', '音声認識（ASR）'),
          t('语音转为文字', 'Audio to transcript', '音声をテキストに変換'),
        ],
        [
          t('工作区对话', 'Workspace dialogue', 'ワークスペースで対話'),
          t('意图、知识检索与工具', 'Intent, retrieval and tools', '意図判定・検索・ツール'),
        ],
      ],
      t('授权的只读预取', 'Authorized read-only prefetch', '許可された読み取り専用の先読み'),
      t('正式输入后重新校验', 'Recheck on confirmed input', '入力確定後に再検証'),
    ),
    route(
      631,
      blue,
      t('端到端', 'Speech to speech', 'エンドツーエンド'),
      'sound',
      [
        [
          t('实时语音模型', 'Realtime voice model', 'リアルタイム音声モデル'),
          t('音频与转写可乱序到达', 'Audio and text can arrive out of order', '音声と文字の到着順は不定'),
        ],
        [
          t('按策略选择回复', 'Apply routing policy', 'ポリシーで応答を選択'),
          t('转交工作区或放行原声', 'Hand off text or admit native audio', '確定文を渡すか音声を許可'),
        ],
      ],
      t('可选的只读引导', 'Optional read-only guidance', '任意の読み取り専用ガイド'),
      t('引导获确认后才能生成', 'Wait for acknowledgement to generate', '確認を受けてから応答を生成'),
    ),
    line('M630 499H473', blue),
    mid(550, 457, t('受控', 'Controlled', '制御対象の'), 18, 600, blue),
    mid(550, 483, t('最终转写', 'final text', '確定文'), 18, 600, blue),
    line('M251 615v59', teal),
    txt(267, 651, t('回复文本', 'Reply text', '応答テキスト'), 19, 700, teal),
    line('M848 615v12q0 13-13 13H600q-13 0-13 13v21', blue),
    mid(702, 666, t('获准的原声', 'Approved audio', '許可済み音声'), 18, 700, blue),
    box(34, 677, 659, 104, 'url(#night)'),
    icon(75, 729, 'layers', '#85f7d9', 35),
    txt(
      110,
      718,
      t('同一通话共用播放队列', 'One playback queue per call', '通話ごとに一つの再生キュー'),
      24,
      700,
      'white',
    ),
    txt(
      110,
      752,
      t(
        '文本出队时合成 TTS，原声直接下发',
        'Synthesize queued text on dequeue, pass audio through',
        'テキストは取り出して合成し、音声はそのまま配信',
      ),
      19,
      500,
      '#d7efff',
    ),
    line('M695 729h85', teal),
    mid(737, 714, 'PCM', 17, 700, teal),
    box(783, 677, 283, 104, '#fff', '#b4d2dc'),
    badge(823, 729, 'play'),
    txt(860, 719, t('终端播放', 'Playback', '端末で再生'), 22, 700),
    txt(860, 751, t('播放完成回执', 'Playback receipt', '再生完了通知'), 18, 500, muted),
    line('M366 846V785', teal),
    txt(382, 823, t('暂停、恢复或停止', 'Pause, resume or stop', '一時停止・再開・停止'), 19, 700, teal),
    line('M925 783v60', muted),
    line('M34 197H26q-11 0-11 11v799q0 11 11 11h6', gold, true),
    box(34, 847, 659, 100, 'white', '#bcdcd9'),
    badge(76, 897, 'chip'),
    txt(114, 887, t('话轮控制', 'Turn control', 'ターン制御'), 22, 700),
    txt(
      114,
      920,
      t(
        '声学起话与主转写 → 语义规则与 Rust / WASM',
        'Onset + main transcript → semantics and Rust / WASM',
        '発話開始と主認識結果 → 意味判定と Rust / WASM',
      ),
      19,
      500,
      muted,
    ),
    line('M695 897h85', muted),
    box(34, 968, 659, 100, '#fff6e7', '#eed6ad'),
    badge(76, 1018, 'search', gold),
    txt(
      114,
      1008,
      t('可选的第二路转写', 'Optional second transcript', '任意の追加文字起こし'),
      22,
      700,
      gold,
    ),
    txt(
      114,
      1041,
      t(
        '另行授权发送音频，仅与主转写比较',
        'Separate consent for audio, comparison only',
        '音声送信に別途許可が必要。主認識との比較のみ',
      ),
      19,
      500,
      muted,
    ),
    line('M695 1018h85', gold, true),
    box(783, 847, 283, 221, '#e5edf7', '#c6d8e9'),
    icon(925, 892, 'scope', blue, 42),
    mid(925, 945, t('轮次观测', 'Turn trace', 'ターンの観測'), 23, 700),
    mid(925, 986, t('控制决策与播放回执', 'Decisions and ACKs', '制御判断と受領通知'), 18, 500, muted),
    mid(925, 1018, t('复核结果', 'Transcript comparison', '照合結果'), 18, 500, muted),
  ].join('\n')
  return { title, desc, lang, section: 'VOICE   /   ROUTING', height: 1100, art: 'voice', body }
}
