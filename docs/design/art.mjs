// Original vector artwork. SVG primitives keep the figures usable in GitHub,
// offline Markdown viewers and print without fonts, scripts or linked media.
const ink = '#132c48'
export const teal = '#007565',
  blue = '#4057b7',
  gold = '#99510e',
  muted = '#46617a'
const xml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
export const txt = (x, y, label, size = 20, weight = 500, fill = ink, anchor = 'start') =>
  `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${xml(label)}</text>`
export const mid = (x, y, label, size, weight, fill) => txt(x, y, label, size, weight, fill, 'middle')
export const box = (x, y, w, h, fill = '#fff', stroke = 'none', r = 16) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>`
export const line = (d, c = muted, dash = false, arrow = true) =>
  `<path d="${d}" stroke="${c}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" fill="none"${dash ? ' stroke-dasharray="6 7"' : ''}${arrow ? ' marker-end="url(#tip' + c.slice(1) + ')"' : ''}/>`
export const dot = (x, y, c = teal, r = 4) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${c}"/>`
const group = (x, y, body, scale = 1) => `<g transform="translate(${x} ${y}) scale(${scale})">${body}</g>`
const icons = {
  mic: 'M8 6a4 4 0 018 0v6a4 4 0 01-8 0z M4 10v2a8 8 0 0016 0v-2M12 20v2',
  sound: 'M2 10v4 M6 6v12 M10 3v18 M14 8v8 M18 5v14 M22 10v4',
  play: 'M4 9h4l6-5v16l-6-5H4z M17 8q4 4 0 8 M20 5q6 7 0 14',
  chat: 'M4 4h16q2 0 2 2v10q0 2-2 2H9l-6 4V6q0-2 1-2 M7 9h10M7 13h6',
  data: 'M3 6a9 3 0 1018 0a9 3 0 10-18 0v12a9 3 0 0018 0V6M3 12a9 3 0 0018 0',
  book: 'M12 6Q8 3 2 4v15q6-1 10 2 4-3 10-2V4q-6-1-10 2v15',
  tasks: 'M7 5H4v16h16V5h-3 M8 3h8v4H8z M8 14l3 3 5-6',
  turn: 'M3 3v10a5 5 0 005 5h12m-5-5 5 5-5 5 M10 3v3a4 4 0 004 4h6m-4-4 4 4-4 4',
  chip: 'M5 5h14v14H5z M9 9h6v6H9z M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3M19 9h3m-3 6h3',
  scope: 'M2 12h5l3-9 4 18 3-9h5',
  fork: 'M10 2h4v4h-4z M12 6v6M4 16v-4h16v4M2 16h5v5H2zM17 16h5v5h-5z',
  layers: 'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
  lock: 'M5 10h14v11H5z M8 10V7a4 4 0 018 0v3 M12 14v3',
  check: 'M12 2l9 4v5q0 7-9 11-9-4-9-11V6zM8 12l3 3 5-6',
  browser: 'M2 4h20v16H2z M2 9h20 M6 6.5h.1 M9 6.5h.1 M7 14h10',
  device: 'M2 9l4-5h12l4 5v10H2z M2 10h20 M6 15h.2m4 0h.2M15 15h4',
  clock: 'M12 2a10 10 0 100 20 10 10 0 100-20z M12 6v6l4 2',
  loop: 'M3 11a9 9 0 0116-5l2 3m0-6v6h-6M21 13a9 9 0 01-16 5l-2-3m0 6v-6h6',
  stop: 'M8 2h8l6 6v8l-6 6H8l-6-6V8z M8 12h8',
  search: 'M10.5 3a7.5 7.5 0 100 15 7.5 7.5 0 100-15 M16 16l6 6',
}
export function icon(x, y, name, c = teal, s = 24) {
  if (!icons[name]) throw new Error('Unknown icon ' + name)
  return group(
    x - s / 2,
    y - s / 2,
    `<path d="${icons[name]}" fill="none" stroke="${c}" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.9"/>`,
    s / 24,
  )
}
export function badge(x, y, name, c = teal) {
  return (
    dot(x, y, c === teal ? '#d9f6ee' : c === gold ? '#fff0da' : c === blue ? '#e8edff' : '#e5eef5', 23) +
    icon(x, y, name, c, 26)
  )
}
function wave(x, y, n, c, step = 5, amp = 1) {
  const bars = Array.from({ length: n }, (_, i) => {
    const h = 3 + Math.round(amp * (10 + 10 * Math.sin(0.29 * i)) * (0.65 + 0.35 * Math.sin(2.5 * i)))
    return `M${x + i * step + 1} ${y - h}v${h * 2}`
  }).join('')
  return `<path d="${bars}" stroke="${c}" stroke-width="${step * 0.58}" stroke-linecap="round"/>`
}
const layers = (x, y, c1, c2, top) =>
  group(
    x,
    y,
    `
<path fill="${c2}" d="M-60 0 0 25 60 0v13L0 39-60 13z"/>
<path fill="${c1}" d="M-60 0 0 25v14L-60 13z"/>
<path fill="${top}" stroke="#efffff" stroke-width="1.6" d="M-60 0 0-25 60 0 0 25z"/>
<g transform="skewY(23)">${dot(-50, 8, '#8effdc', 2.5)}${dot(-42, 8, '#8effdc', 2.5)}${box(-30, 6, 20, 3, '#fbffff', 'none', 1)}</g>`,
  )
function vignette(kind) {
  // A waveform, stacked compute tiles and the signal source share an isometric base.
  const stack =
    layers(0, 0, '#275e82', '#173753', '#75b4ca') +
    layers(0, -20, '#6499c2', '#36648a', '#d2e8f7') +
    layers(0, -40, '#91c3de', '#649cc9', 'url(#ice)')
  const mic = `<ellipse cy="17" rx="25" ry="7" fill="#163554"/>
    ${box(-4, -9, 8, 26, '#1e5071', 'none', 3)}
    <path d="M-24-39v10a24 24 0 0048 0v-10" fill="none" stroke="#153d60" stroke-width="6" stroke-linecap="round"/>
    ${box(-16, -77, 32, 63, 'url(#steel)', '#325475', 16)}
    ${Array.from({ length: 6 }, (_, i) => line('M-13 ' + (-63 + 6 * i) + 'h13', '#78e8d1', false, false)).join('')}
    ${dot(7, -29, '#affde5', 3)}`
  const panel = `<g transform="skewY(15)">${box(-40, -66, 81, 63, '#5289ac', 'none', 7)}
    ${box(-44, -63, 81, 63, '#ffffff', '#99bed4', 7)}
    ${box(-38, -56, 69, 49, 'url(#night)', 'none', 4)}
    ${dot(-32, -48, '#85f9d7', 2)}${dot(-25, -48, '#87afd7', 2)}
    ${kind === 'metrics' ? Array.from([10, 16, 12, 25, 20, 30], (h, i) => box(-31 + 10 * i, -12 - h, 6, h, '#69edd6', 'none', 2)).join('') : wave(-32, -28, 15, '#70efcb', 4, 0.72)}</g>`
  const note = `<g transform="skewY(14)">${box(-29, -68, 63, 77, '#82aeca', 'none', 7)}
    ${box(-35, -64, 63, 78, 'white', '#8fbad2', 7)}${icon(-4, -36, 'check', teal, 34)}
    ${box(-24, -10, 42, 4, '#80a9bf')}${box(-24, -1, 27, 4, '#80a9bf')}</g>`
  return group(
    856,
    90,
    wave(-122, -24, 77, '#c9e4ec', 4, 1.2) +
      group(125, -6, stack, 0.92) +
      group(125, -45, icon(0, 0, 'chip', blue, 31), 0.85) +
      layers(0, 0, '#19aa98', '#00786d', 'url(#sea)') +
      (kind === 'voice' ? mic : kind === 'review' ? note : panel) +
      group(58, -4, wave(-20, -5, 10, '#007e77', 4, 0.65)) +
      dot(51, -62, '#3dbfae', 4) +
      dot(-66, 15, '#93a6eb', 4),
  )
}
function gradient(name, colors) {
  return `<linearGradient id="${name}" x2="1" y2=".35">${colors.map((c, i) => `<stop offset="${i / (colors.length - 1)}" stop-color="${c}"/>`).join('')}</linearGradient>`
}
export function svg({ title, desc, section, height, body, width = 1100, art = 'runtime', lang = 'zh' }) {
  const markers = [teal, blue, muted, gold]
    .map(
      (c) =>
        `<marker id="tip${c.slice(1)}" markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="12" refX="10" refY="6" orient="auto"><path d="M0 0 11 6 0 12 2 6Z" fill="${c}"/></marker>`,
    )
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xml:lang="${lang}" role="img" aria-labelledby="title description">
<title id="title">${xml(title)}</title>
<desc id="description">${xml(desc)}</desc>
<defs>
${gradient('sky', ['#f3fafa', '#f8fbff', '#ecf3fa'])}
${gradient('night', ['#102c47', '#194c64'])}
${gradient('sea', ['#dbfff3', '#65d9bc'])}
${gradient('ice', ['#ffffff', '#acd9ee'])}
${gradient('steel', ['#1e3957', '#285479', '#6596ad', '#325476'])}
${markers}
<pattern id="grid" width="18" height="18" patternUnits="userSpaceOnUse"><circle cx="4" cy="4" r="1.1" fill="#bfd6e4"/></pattern>
</defs>
${box(0, 0, width, height, 'url(#sky)', 'none', 22)}
${box(width === 600 ? 392 : 691, 10, width === 600 ? 195 : 390, width === 600 ? 100 : 137, 'url(#grid)', 'none', 22)}
<g font-family="Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei', 'Noto Sans CJK ${lang === 'ja' ? 'JP' : 'SC'}', sans-serif">
${icon(49, 43, 'sound', teal, 31)}
${txt(74, 49, 'ServiceCat', 21, 700, teal)}
${txt(201, 49, '/   ' + section, width === 600 ? 19 : 17, 600, muted)}
${txt(32, width === 600 ? 95 : 106, title, width === 600 ? 32 : 36, 700)}
${width === 600 ? group(-40, 8, vignette(art), 0.59) : vignette(art)}
${body}
</g>
</svg>
`
}
