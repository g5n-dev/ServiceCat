// The customer may deny the instruction before or after its object.
// Distinguish that from "不要 X，改为 Y", which has a replacement of its own.
export const denial =
  /(?:不曾|并未|从未|没有?|还没|未|不)(?:曾经?|明确|正式|给过|给你|这么|这样|那么)?(?:同意|确认|授权|允许|要求|叫|让|嘱咐|说|提(?!交|供|醒)|打算|决定|答应|点头|批准|认可|接受|确定|准备|许可|承诺|委托|赞成|答复|授意)|(?:没有?|未)(?:想(?:好|过)?|打算|要(?!求)|申请|这个意思)|(?<!是)不是(?:我)?(?:要|想|叫|让|在(?:要求|申请|办理|提交)|申请|的意思|这个意思)|不代表(?:我)?(?:同意|确认|授权|答应|接受)|(?:我|本人)?(?:拒绝|否认)(?!原因|理由)|(?:\b(?:never|without|not|no)|n['’]t)\s+(?:my |give |giving |given |you |to )*(?:authori[sz](?:e[ds]?|ation)|agree[ds]?|consent(?:ed)?|permission|approv(?:e[ds]?|al)|ask(?:ed)?|request(?:ed)?|accept(?:ed)?)\b|\bi (?:decline[ds]?|refuse[ds]?)\b/

// With no object the fragment cannot identify an existing approval.
// It does close an unfinished instruction, including across voice finals.
export function refusalFragment(raw: string) {
  if (raw.length > 80 || !/[没未不拒否]|\b(?:not|never|decline|refuse)\b|n['’]t/i.test(raw)) return false
  const text = raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '')
    .trim()
  const predicate = denial.exec(text)
  if (!predicate) return false
  const before = text.slice(0, predicate.index).trim()
  const after = text.slice(predicate.index + predicate[0].length).trim()
  return (
    /^(?:我|本人|还|可|又|根本|从来|刚才|并|也|真的|之前|暂时|其实|都|现在){0,5}$|^(?:i )?(?:did|do|have|had)?$/.test(
      before,
    ) &&
    /^(?:过|了|啊|呀|呢|要|让你|可以|申请|办理|办|你|你办|你办理|你提交|这么做|这么办|好|行|的|这件事|to|it){0,3}[!,.。?]*$/.test(
      after,
    )
  )
}

// Only an explicit new command, with its own complete ID, may supersede
// an introductory remark about an earlier decision. No conditions, prior
// order identifiers, extra operations or trailing clauses are accepted.
const renewed =
  /^(?:我?(?:刚才|之前|原先)(?:还)?(?:没(?:有)?(?:同意|答应|授权|确认)|不是申请(退款|退货|取消订单))|我?(?:没有拒绝|不是不同意|没有取消申请|不是要问政策)|(?:我)?(?:之前|刚才)只是咨询)[,，。;；]\s*((?:我)?(?:现在|接下来)?(?:正式|明确|确认|麻烦|请|我要)(?:确认|提交|办理|申请|直接|给我|帮我){0,3}(退款|退货|取消订单)\s*SC\d{8}[！!。.]?)$/i
export function renewedRequest(text: string) {
  if (!/[没不咨]/.test(text) || text.length > 96) return
  const match = renewed.exec(text.trim())
  if (match && (!match[1] || match[1] === match[3])) return match[2]
}
