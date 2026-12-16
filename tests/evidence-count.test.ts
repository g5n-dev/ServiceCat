import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  countEvidenceTags,
  normalizeEvidenceTags,
  splitEvidenceTags,
  visitEvidenceTags,
} from '../evidenceTags.ts'
import { tagKey } from '../evidenceOntology.ts'
import { ontologyLimits } from '../ontology.ts'

// Stored reports are read from JSON. Exercise older runtime representations
// as well as the string exposed by the current EvidenceRow type.
function compare(raw: unknown) {
  const value = raw as string | undefined
  const seen: string[][] = []
  const visit = (key: string, label: string) => seen.push([key, label])
  let expected: string[]
  try {
    expected = splitEvidenceTags(value)
  } catch (error) {
    assert.ok(error instanceof Error)
    assert.throws(() => countEvidenceTags(value), { name: error.name, message: error.message })
    assert.throws(() => visitEvidenceTags(value, visit), { name: error.name, message: error.message })
    assert.deepEqual(seen, [])
    return
  }
  assert.equal(countEvidenceTags(value), expected.length, JSON.stringify(raw))
  assert.equal(visitEvidenceTags(value, visit), expected.length)
  assert.deepEqual(
    seen,
    expected.map((label) => [tagKey(label), label]),
  )
  const canonical = normalizeEvidenceTags(raw)
  assert.equal(countEvidenceTags(canonical), splitEvidenceTags(canonical).length, canonical)
  seen.length = 0
  visitEvidenceTags(canonical, visit)
  assert.deepEqual(
    seen,
    splitEvidenceTags(canonical).map((label) => [tagKey(label), label]),
  )
}

test('报告中的规范标签按大小写去重并保留不同词组，空行、旧版数组和混合分隔符与正式解析一致', () => {
  assert.equal(countEvidenceTags(), 0)
  assert.equal(countEvidenceTags('VIP|vip|Vip|售后|售后 VIP|售后 vip|A_B|a-b|a.b|a:b'), 7)
  for (const raw of [
    undefined,
    '',
    ' ',
    '   | || ||',
    'x||X|y|Y|',
    '  x  y|X Y|x y  |x  | x|x  Y',
    '代理 A|代理 B|代理  C | 代理 c',
    '优惠，优惠;售后；售后、Ａ｜Ａ｜VIP',
    'A\u00a0B|A\u3000B|A B',
    [],
    [''],
    ['A', 'a|Ｂ', 'b', '', '售后  服务'],
    [['内嵌数组']],
    ['X', 2],
    null,
    false,
    {},
    0,
  ])
    compare(raw)
})

test('稳定汉字和英文数字逐码点核对，兼容字符、组合字符、非 BMP 和特殊大小写也按原语义去重', () => {
  for (const [lo, hi] of [
    [0x20, 0x7e],
    [0x3400, 0x4dbf],
    [0x4e00, 0x9fff],
  ]) {
    for (let code = lo; code <= hi; code++) {
      const ch = String.fromCodePoint(code)
      const value = ch + 'A|' + ch + 'a|' + ch + '乙|乙'
      assert.equal(countEvidenceTags(value), splitEvidenceTags(value).length, 'U+' + code.toString(16))
    }
  }
  for (const raw of [
    '𠀀|𠀁|𠀀|中文',
    'Å|A\u030a|Å|É|e\u0301',
    '神|神|車|車|㍿|株式会社',
    'K|K|İ|i\u0307|I|i|ß|SS|Σ|σ|ς|ΟΣ|ος',
    'ﬃ|FFI|ＶＩＰ|vip|Ａ｜Ｂ',
    '📦|📦|☕|☕️|🐈',
  ])
    compare(raw)
})

test('控制字符、隐藏字符及不完整代理项仍报原始错误，不因首尾空白、已有同名项而绕过', () => {
  for (const bad of [
    '\x00',
    '\x1f',
    '\x7f',
    '\x85',
    '\n',
    '\r',
    '\t',
    '\u2028',
    '\u2029',
    '\u202e',
    '\u200d',
    '\uFEFF',
    '\ud800',
    '\udfff',
  ]) {
    compare(bad + 'X')
    compare('X|x' + bad)
    compare(['X', 'x', '旧' + bad + '标签'])
  }
})

test('多语标签先归一化再分隔，逐项转换大小写，长度按原始和归一化后的码点分别校验', () => {
  for (const value of [
    'ΟΣ|ΟΣΑ|ος|οσ|Σ|σ|ς|A.Σ|A.ΣΑ',
    '주문|주문|İADE|i\u0307ade|ส่งของ|الطلب|भुगतान|📦 A|📦 a',
    'ⓋＩＰ｜vip；返品、返品|㍿|株式会社',
    '🛟'.repeat(80) + '｜🚚',
    'İ'.repeat(80) + '|İ',
    '交付\u202f计划|交付 计划|租户\u2009名称|租户 名称',
    'Ａ\u00a0\u00a0B|A B|\u3000Ａ\u3000',
    '返品|商品｜新标签，' + '📦'.repeat(81),
    '📦|नमस्ते|最後\u2066',
  ])
    compare(value)
})

test('标签个数以去重后为准，原始长度、归一化后单项长度和多重越界的错误优先级保持不变', () => {
  const { name, tagsPerTurn } = ontologyLimits
  const all = Array.from({ length: tagsPerTurn }, (_, i) => 'Tag-' + i)
  const full = all.join('|')
  assert.equal(countEvidenceTags(full + '|tag-0'), tagsPerTurn)
  assert.equal(countEvidenceTags('📦'.repeat(name)), 1)
  for (const raw of [
    full,
    full + '|多一项',
    full + '|ｔＡＧ－１',
    full + '|新项|' + 'x'.repeat(name + 1),
    full + '|' + 'x'.repeat(name + 1),
    full + '|多一项|\n',
    all.map((v) => v.padEnd(name, '中')).join('|'),
    'A'.repeat(name + 1),
    '📦'.repeat(name + 1),
    'ﬃ'.repeat(27),
    'x|'.repeat(2048),
    'x|'.repeat(2048) + 'x',
    ' '.repeat(4095) + 'x',
    ' '.repeat(4096) + 'x',
    Array(4097).fill(''),
    Array(4098).fill(''),
  ])
    compare(raw)
})

test('固定种子的混合数据与原解析逐项比较，成功时同时检查规范化后的报告', () => {
  let seed = 20261215
  const pick = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % n
  }
  const alphabets = [
    '配送售后等级aAbBX9_.:-',
    'aAbBXxYY||  |  |中',
    'A|Ａｂ；｜ab;、台㍿éＥ\u0301📦İ가',
    ' x| \u00a0\u200b\u202e\n\t\udfff',
  ].map((v) => Array.from(v))
  for (let i = 0; i < 2400; i++) {
    const chars = alphabets[i % alphabets.length]
    const words = Array.from({ length: pick(16) + 1 }, () =>
      Array.from({ length: pick(14) + 1 }, () => chars[pick(chars.length)]).join(''),
    )
    words.push(words[pick(words.length)].toUpperCase())
    compare(i % 5 === 0 ? words : words.join('|'))
  }
})
