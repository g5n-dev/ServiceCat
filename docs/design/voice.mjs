import { box, dot, icon, line, mid, muted, teal, blue, gold, txt } from './art.mjs'

// One primary per drawing. The dashed control connection has no reply
// generation rights. A controlled transcript is a handoff, not a new ASR.
export function pipeline(lang, primary) {
  const t = (zh, en, ja) => ({ zh, en, ja })[lang]
  const cascade = primary === 'cascade'
  const c = cascade ? teal : blue
  const title = cascade
    ? t('级联语音的处理顺序', 'Cascade voice path', 'カスケード方式')
    : t('端到端语音的处理顺序', 'Realtime voice path', 'リアルタイム音声方式')
  const desc = cascade
    ? t(
        '级联主路将终端语音交给工作区识别和业务处理，排队的回复文本在出队时合成。默认不向实时模型发送音频。',
        'The workspace transcribes speech, resolves intent and runs any tasks. Text is synthesized on dequeue. No realtime audio request is made by default.',
        '主経路は音声認識、意図判定と業務処理、音声合成の順。初期設定ではリアルタイムモデルに音声を送信しない。',
      )
    : t(
        '实时模型直接接收音频。策略可放行原声或转交有效终稿，后者复用终稿，无需再调用工作区 ASR。',
        'The realtime model consumes audio. Policy can admit native audio or hand off a final transcript without another workspace ASR request.',
        '音声を直接モデルに送信。音声応答を許可するか、確定文を業務処理に引き渡す。引き渡し時の再認識は不要。',
      )
  function step(i, symbol, name, detail) {
    const y = 231 + 145 * i
    return (
      line(`M278 ${y - 36}v33`, c) +
      box(20, y, 519, 108, 'white', cascade ? '#abd9d0' : '#bfcbf2') +
      dot(62, y + 54, cascade ? '#dbf7ee' : '#e5ebff', 24) +
      icon(62, y + 54, symbol, c, 27) +
      txt(102, y + 44, name, 26, 700, c) +
      txt(102, y + 82, detail, 22, 500, muted)
    )
  }
  const steps = cascade
    ? [
        step(
          0,
          'mic',
          t('工作区 ASR', 'Workspace ASR', '音声認識（ASR）'),
          t('识别当前话段，提供主转写', 'Transcribe the speech segment', '発話区間をテキストに変換'),
        ),
        step(
          1,
          'chat',
          t('意图、工具与对话', 'Intent, tools and dialogue', '意図判定と業務処理'),
          t(
            '可先只读预取，确认后再调用工具',
            'Prefetch reads, verify before action',
            '先読み後に権限と引数を再確認',
          ),
        ),
        step(
          2,
          'layers',
          t('文本进入播放队列', 'Queue reply text', 'テキストを再生キューへ'),
          t('出队时调用 TTS，按序下发', 'Run TTS on dequeue and stream', '取り出し時に音声合成（TTS）'),
        ),
      ]
    : [
        step(
          0,
          'sound',
          t('实时语音模型', 'Realtime voice model', 'リアルタイム音声モデル'),
          t(
            '直接收音，转写与音频可乱序',
            'Audio and text may arrive out of order',
            '音声と認識結果の到着順は不定',
          ),
        ),
        step(
          1,
          'fork',
          t('按策略决定回复方式', 'Apply the routing policy', 'ポリシーで応答方法を決定'),
          t('直通、问候分流或只读引导', 'Direct, intent or guided', '直接応答・挨拶判定・ガイド'),
        ),
        step(
          2,
          'layers',
          t('只放行一个播放来源', 'One playback source', '再生元は一つだけ'),
          t(
            '模型原声或转交后的工作区 TTS',
            'Native audio or TTS after handoff',
            '音声応答か引き渡し後の合成音声',
          ),
        ),
      ]
  const body = [
    box(20, 119, 560, 76, 'url(#night)'),
    icon(61, 157, 'device', '#83f6d7', 30),
    txt(91, 166, t('语音终端', 'Endpoint', '音声端末'), 24, 700, 'white'),
    txt(
      550,
      166,
      t('PCM 上行与分段', 'PCM and segmentation', 'PCM 入力と区間検出'),
      23,
      500,
      '#d5edf9',
      'end',
    ),
    ...steps,
    line('M540 285h18q12 0 12 12v355q0 12-12 12H359q-12 0-12 12v9', muted, true),
    line('M278 631v54', c),
    box(20, 688, 560, 138, 'url(#night)'),
    icon(60, 728, 'chip', '#95f9db', 30),
    txt(
      93,
      737,
      t('全程控制 · Rust / WASM', 'Rust / WASM turn control', '全区間の制御 · Rust / WASM'),
      26,
      700,
      '#9ef4df',
    ),
    txt(
      47,
      774,
      t(
        '结合起话和主转写，控制暂停、恢复与停止',
        'Onset and text guide pause, resume or stop',
        '発話開始と主認識結果から再生を制御',
      ),
      22,
      500,
      'white',
    ),
    txt(
      47,
      807,
      t(
        '终端播放回执与控制事件进入轮次观测',
        'Trace playback receipts and turn decisions',
        '再生完了と制御判断をターンごとに記録',
      ),
      22,
      500,
      'white',
    ),
    box(20, 850, 560, 136, '#fff3e0', '#ecd7b0'),
    icon(58, 888, cascade ? 'lock' : 'turn', gold, 27),
    txt(
      88,
      897,
      cascade
        ? t('默认不请求实时模型', 'No realtime model by default', '既定ではリアルタイム処理なし')
        : t('仅在受控交接时', 'Controlled handoff only', '制御された引き渡し時のみ'),
      25,
      700,
      gold,
    ),
    txt(
      44,
      936,
      cascade
        ? t(
            '另开问候候选会提前外发音频。',
            'Opt-in greeting requests send audio early.',
            '任意の挨拶候補は音声を先に送信。',
          )
        : t(
            '将有效终稿交给工作区处理业务。',
            'Reuse the final transcript for business tasks.',
            '確定文をそのまま業務処理に使用。',
          ),
      22,
      500,
    ),
    txt(
      44,
      968,
      cascade
        ? t(
            '即使最后没有采用，也可能计费。',
            'Discarded requests may still incur costs.',
            '不採用でも課金される場合がある。',
          )
        : t('复用原有转写，跳过工作区 ASR。', 'Skip workspace ASR.', 'ワークスペースでの再認識は省略。'),
      22,
      500,
    ),
  ].join('\n')
  return { title, desc, lang, section: primary.toUpperCase(), width: 600, height: 1008, art: 'voice', body }
}
