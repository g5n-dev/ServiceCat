import { box, dot, icon, line, mid, muted, teal, blue, gold, txt } from './art.mjs'

// Lifelines run top to bottom. Dashed arrows are returns. All labels sit
// above their path, so a monochrome print also preserves direction.
function actors(xs, names, symbols, end) {
  return xs
    .map(
      (x, i) =>
        box(x - 112, 149, 224, 60, 'url(#night)') +
        icon(x - 81, 179, symbols[i], '#89fadd') +
        mid(x + 15, 187, names[i], 21, 700, 'white') +
        line('M' + x + ' 209V' + end, '#adc3d7', true, false),
    )
    .join('')
}
function message(y, a, b, label, c = teal, reply = false) {
  return (
    line(`M${a} ${y}H${b + (a < b ? -2 : 2)}`, c, reply) +
    dot(a, y, c, 4) +
    mid((a + b) / 2, y - 10, label, 18, 600, c)
  )
}
function note(x, y, w, label, c = muted) {
  return (
    box(x, y, w, 40, c === gold ? '#fff0d9' : '#e4eff7', 'none', 9) +
    mid(x + w / 2, y + 27, label, 18, 600, c)
  )
}
export function browserVoice() {
  const [browser, host, rust, asr] = [150, 429, 685, 950]
  return {
    title: '浏览器从采音到收到回复',
    desc: '浏览器经工作台把 PCM 送入 Rust 分段。工作台调度 ASR 并返回语义判断。由浏览器控制播放并提交确认后的客户输入。',
    art: 'voice',
    section: 'BROWSER   /   VOICE',
    height: 955,
    body: [
      actors(
        [browser, host, rust, asr],
        ['浏览器', '工作台', 'Rust 音频', '已配置的 ASR'],
        ['browser', 'fork', 'sound', 'chat'],
        860,
      ),
      message(260, browser, host, '采集 PCM 帧'),
      message(304, host, rust, '音频帧与声学配置'),
      message(348, rust, host, '检测到起话', blue, true),
      message(392, host, browser, '起话信号', blue, true),
      note(35, 410, 310, '按策略暂停、立即打断或继续', gold),
      message(492, rust, host, '片段预览或最终分段', blue, true),
      message(538, host, asr, '调度识别，预览仅限符合条件的本机 Whisper'),
      message(585, asr, host, '临时转写或最终转写', blue, true),
      message(631, host, browser, '文本、片段 ID 与语义判断', blue, true),
      note(35, 653, 310, '按语义判断恢复或停止播放', gold),
      message(740, browser, host, '提交确认的客户输入'),
      note(338, 759, 274, '工作区处理对话与任务'),
      message(845, host, browser, '返回会话事件与回复', blue, true),
      box(34, 873, 1032, 56, '#def4ed'),
      icon(70, 901, 'play', teal),
      txt(102, 909, '浏览器按需请求语音合成，或使用浏览器朗读。播放由当前页面管理。', 20, 600, teal),
    ].join('\n'),
  }
}
export function guided() {
  const [endpoint, host, model] = [150, 500, 950]
  function order(x, first, rows) {
    const c = x < 500 ? blue : teal
    return (
      box(x, 540, 504, 246, c === blue ? '#e8eeff' : '#e1f6ef') +
      txt(x + 24, 579, first, 23, 700, c) +
      line(`M${x + 36} 612v134`, c, false, false) +
      rows
        .map((label, i) => dot(x + 36, 614 + i * 43, c, 6) + txt(x + 59, 621 + i * 43, label, 19, 550))
        .join('')
    )
  }
  return {
    title: '实时语音的引导确认与最终转写',
    section: 'REALTIME   /   GUIDED',
    art: 'voice',
    height: 1140,
    desc: '中间转写可早于或晚于提交。实时模型匹配确认本轮指令后才允许生成，原声交付还需有效终稿和授权。回退时避免重复回复。',
    body: [
      actors(
        [endpoint, host, model],
        ['语音终端', '控制层与宿主', '实时模型'],
        ['device', 'chip', 'sound'],
        455,
      ),
      message(255, model, host, '初始会话配置已确认', blue, true),
      message(295, endpoint, host, '起话与 PCM'),
      message(336, host, model, 'append 持续上传'),
      message(379, host, model, '话段结束时 commit 一次'),
      note(34, 330, 365, '中间转写可早于或晚于 commit', gold),
      note(34, 386, 580, '意图足够明确时预取只读状态，发送引导前复核授权'),
      message(466, host, model, 'session.update 发送本轮指令'),
      line('M725 466v15q0 10-10 10H297q-11 0-11 11v34', blue),
      line('M725 466v15q0 10 10 10h68q11 0 11 11v34', teal),
      mid(550, 523, '等待匹配确认，最长 750 ms', 18, 700, muted),
      order(34, '引导确认先到', [
        'session.updated 匹配本轮指令',
        '发送 response.create',
        '候选音频最多暂存 64 KiB',
        '收到最终转写，检查是否改口',
      ]),
      order(562, '最终转写先到', [
        '收到最终转写，检查是否改口',
        '等待 session.updated 匹配本轮指令',
        '发送 response.create',
        '按策略接收候选音频',
      ]),
      line('M286 787v12q0 10 10 10H540q10 0 10 10v9', blue),
      line('M814 787v12q0 10-10 10H560q-10 0-10 10v9', teal),
      box(34, 831, 1032, 64, 'url(#night)'),
      icon(82, 863, 'check', '#9ffadb', 30),
      mid(550, 871, '交付前核对话段标识、终稿、证据与授权，并检查是否已经下发', 22, 700, 'white'),
      ...[
        ['核验通过', '提交一次并取得播放权', '按协商增量发送 PCM', teal],
        ['改口、超限或确认失败', '丢弃候选。有有效终稿且', '尚未交付时可转交工作区', gold],
        ['无有效终稿或已经交付', '不自动补答', '避免重复播报或误执行', muted],
      ].map(([name, a, b, c], i) => {
        const x = 198 + 352 * i
        return (
          line(`M${x} 895v35`, c) +
          box(x - 164, 933, 328, 171, 'white', '#ccdce8') +
          mid(x, 981, name, 22, 700, c) +
          mid(x, 1022, a, 19, 500) +
          mid(x, 1055, b, 19, 500)
        )
      }),
    ].join('\n'),
  }
}
