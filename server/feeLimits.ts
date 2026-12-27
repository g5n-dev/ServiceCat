import type { FeeContext } from '../routing.ts'

// Recognize the complete product before the more permissive store name.
// With "耳机北京门店" the store is 北京门店, never the entire phrase.
// Longer product names and explicit bundles must win over their prefixes.
const product =
  /^(?:(?:[a-z]+\d[\da-z.]*|蓝牙|无线|有线|智能|游戏|运动)?(?:手机耳机套装|笔记本电脑|平板电脑|扫地机器人|耳机保护套|耳机盒|手机壳|手机膜|电脑包|相机包|充电器|充电宝|数据线|耳机线|电源线|适配器|咖啡杯|保温杯|运动鞋|耳机|手机|相机|电脑|平板|手表|音箱|键盘|鼠标|电视|冰箱|洗衣机|商品|产品)(?:pro|max|plus|[a-z]?\d[\da-z.]*)?|[a-z]{1,5}\d[\da-z.]{0,10})/
const location = /^(?:[\p{Script=Han}a-z0-9]{1,14}?(?:店中店|门店|旗舰店|分店|直营店|专卖店|地区|店))/u
const audience =
  /^(?:(?:非|普通|白金卡?|铂金卡?|金卡?|银卡?|钻石|高级|超级|svip|vip)?会员|s?vip|(?:non[ -]?|gold |silver |platinum )?members?)/
const badPlace =
  /非|不|没|无(?:需|法|关|效|其他)|除|与|或|以及|还是|其他|其它|另外|同一|前面|刚才|这个|那个|那家|哪|这家|别的|上次|地址|订单|查|寄|取消|退|修改|会员|线上|线下|门店.+店|^sc\d|^[本这那家](?:门)?店$|商品|产品|耳机|手机|相机|平板|电脑|手表|音箱|键盘|鼠标|电视|冰箱|洗衣机|套装|[a-z]\d/
type Limits = Omit<FeeContext, 'service'>

export function limits(value: string) {
  const parts: Limits = {}
  if (value.length > 64 || /sc\d{3,}/.test(value)) return
  for (let n = 0; value && n < 4; n++) {
    const group = value.match(audience)?.[0]
    const channel = value.match(/^(?:线上|线下|官网|小程序|app|网店|实体店)/)?.[0]
    const item = value.match(product)?.[0]
    const word = group || channel || item || value.match(location)?.[0]
    const kind = group ? 'audience' : channel ? 'channel' : item ? 'product' : 'place'
    if (!word || parts[kind] || (kind === 'place' && badPlace.test(word))) return
    parts[kind] = word
    value = value.slice(word.length).replace(/^的/, '')
  }
  if (!value) return parts
}

// Unknown and repeated words stay literal. Never drop them from a fee
// comparison. Member tiers are checked separately on each side.
export function normalizedScope(value: string) {
  if (!/店|地区|线上|线下|官网|小程序|app/.test(value)) return value
  const parts = limits(value)
  if (!parts || parts.audience) return value
  return (parts.place ?? '') + (parts.channel ?? '') + (parts.product ?? '')
}

// A new store must not silently erase an unknown product before a
// generic "店". Allow a compound branch name after a recognized city
// prefix. Otherwise require one word, or ask for the complete question.
// This bounded vocabulary recognizes a place, never a document or rate.
const city =
  /(?:北京|上海|天津|重庆|广州|深圳|杭州|南京|苏州|无锡|宁波|济南|青岛|西安|成都|武汉|长沙|郑州|合肥|南昌|厦门|福州|哈尔滨|长春|沈阳|大连|石家庄|太原|呼和浩特|昆明|南宁|贵阳|海口|兰州|银川|西宁|乌鲁木齐|拉萨|香港|澳门|台北)/
const storeSuffix =
  /(?:门店|地区|旗舰店|分店|直营店|专卖店|体验店|店中店|总店|中心店|折扣店|专营店|[0-9]+号店|店)$/
let words: Intl.Segmenter | undefined
export function uncertainPlace(place: string) {
  const name = place.replace(storeSuffix, '')
  if (name === place || name.length <= 2) return false
  const first = city.exec(name)
  // A geographic product name can precede the actual location.
  // Replacing all of 北京烤鸭南京门店 would silently discard 北京烤鸭.
  if (first) return first.index !== 0 || city.test(name.slice(first[0].length))
  words ??= new Intl.Segmenter('zh', { granularity: 'word' })
  return words.segment(name).containing(0)?.segment !== name
}
