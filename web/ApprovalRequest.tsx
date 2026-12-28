import { feeDecisionText } from '../feeDecision'
import { Fragment } from 'react'
import type { Task } from '../shared'
import type { RequestSource } from './requestEvidence'
import { useT } from './i18n'

export function requestConditions(input: Record<string, unknown>) {
  return [
    input.shipping_status === 'not_shipped' && '仅限未发货',
    input.shipping_status === 'shipped' && '仅限已发货',
    input.order_time === 'yesterday' && '仅限昨天的订单',
  ].filter((s): s is string => typeof s === 'string')
}

function RequestConditions({ input }: { input: Record<string, unknown> }) {
  const tr = useT()
  const conditions = requestConditions(input).map(tr)
  if (!conditions.length) return null
  return (
    <>
      <dt>{tr('用户限定条件')}</dt>
      <dd className="ad-condition">{conditions.join(' · ')}</dd>
    </>
  )
}

export function ApprovalRequest({
  task,
  source,
  locate,
}: {
  task: Task
  source?: RequestSource
  locate?: (messageId: string) => void
}) {
  const tr = useT()
  const { input } = task
  const changed = source && (source.current.changed || source.prior.some((item) => item.changed))
  const clause =
    source &&
    typeof input.orderId === 'string' &&
    typeof input.text === 'string' &&
    source.current.text !== input.text &&
    feeDecisionText(source.current.text, input.orderId) === input.text
  const scoped = clause || (source?.current.mixed && source.current.text !== input.text)
  const text = source && !scoped ? source.current.text : input.text
  return (
    <>
      {typeof input.orderId === 'string' && (
        <>
          <dt>{tr('订单号')}</dt>
          <dd>
            <b>{input.orderId}</b>
          </dd>
        </>
      )}
      <RequestConditions input={input} />
      {(task.capabilityId === 'order.address' || input.intent === 'order.address') &&
        typeof input.address === 'string' && (
          <>
            <dt>{tr('变更后地址')}</dt>
            <dd>
              <b>{input.address}</b>
            </dd>
          </>
        )}
      {source === null && (
        <>
          <dt>{tr('原始请求')}</dt>
          <dd className="op-warning">{tr('原请求关联无效，请核对来源会话。')}</dd>
        </>
      )}
      {source?.lookupQuery && (
        <>
          <dt>{tr(task.status === 'waiting_approval' ? '待检索问题' : '实际检索问题')}</dt>
          <dd>
            <strong className="receipt-message">{source.lookupQuery}</strong>
          </dd>
        </>
      )}
      {source?.prior.map((item, index) => (
        <Fragment key={item.messageId}>
          <dt>
            {tr(
              index === 0 ? (changed ? '更改前的请求' : '原始请求') : item.changed ? '条件更新' : '补充发言',
            )}
          </dt>
          <dd>
            <div className="receipt-message">{item.text || '—'}</div>
            {locate && (
              <button
                type="button"
                className="op-link"
                data-request-source={item.messageId}
                onClick={() => locate(item.messageId)}
              >
                {index ? tr('查看补充发言') + ' ' + index : tr('查看原始请求')}
              </button>
            )}
          </dd>
        </Fragment>
      ))}
      {typeof text === 'string' && (
        <>
          <dt>
            {tr(
              clause
                ? '本单申请原话'
                : !source || scoped
                  ? '任务文本'
                  : source.current.changed
                    ? '条件更新'
                    : source.prior.length
                      ? '本轮补充'
                      : '用户原话',
            )}
          </dt>
          <dd>
            <div className="receipt-message">{text}</div>
            {locate && scoped && source && (
              <button
                type="button"
                className="op-link"
                data-request-source={source.current.messageId}
                onClick={() => locate(source.current.messageId)}
              >
                {tr('查看本轮发言')}
              </button>
            )}
          </dd>
        </>
      )}
    </>
  )
}
