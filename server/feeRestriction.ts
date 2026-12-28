import type { IntentRule, Session } from '../shared.ts'
import { confirmsFee } from './orderConsultation.ts'
import { unconditionalRequest } from './orderCondition.ts'

export const unresolvedFee =
  '原申请的费用条件尚未核实，本次未提交变更。请先核实费用，确认接受后再说明操作和完整订单号。'
export const unresolvedCombined = '费用及其他条件尚未核实。本次未提交变更，请转人工核实全部条件。'

// Inspect only the history preceding this new write. A later objection
// to the price cannot retroactively cancel an already submitted request.
// Never borrow a price confirmation from an intervening question or read.
export function feeBlock(
  session: Session,
  before: number,
  operation: string,
  orderId: string | undefined,
  input: string,
  rules: IntentRule[],
) {
  for (let n = before; n >= 0; n--) {
    const m = session.messages[n]
    if (m.role !== 'user') continue
    const fee = m.caseInfo?.feeClarification ?? m.caseInfo?.feeWithoutOrder
    if (!fee || fee.operation !== operation) continue
    if ('orderId' in fee && orderId && fee.orderId !== orderId) continue
    if (fee.combined) return unresolvedCombined
    if (orderId && (confirmsFee(input, rules) || unconditionalRequest(input))) continue
    return unresolvedFee
  }
}
