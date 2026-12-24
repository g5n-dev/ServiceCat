import { TaskDetails } from './TaskReview'
import { ambienceScenes } from '../trainingTts'
import { useState } from 'react'
import { ArrowUpRight, Download, Trash2, RefreshCw } from 'lucide-react'
import type {
  TrainingMeta,
  TrainingBoard,
  TrainingExport,
  TrainingFormat,
  TrainingRecord,
  TrainingScope,
} from '../training'
import { relativeRewards, trainingTurns, type TrajectoryLabel } from '../training'
import { verdictNames, issueNames, outcomeNames } from './TrajectoryReview'
import { formats, kindKeys, kinds, scopes } from './trainingDraft'
import { useT } from './i18n'
import { api, Modal, Empty, format as time, type PageProps } from './ui'

const refOf = ({ id, revision }: TrainingMeta) => ({ id, revision })
function download(text: string, format: TrainingFormat, scope: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/x-ndjson;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = 'servicecat-' + scope + '-' + format + '-' + new Date().toISOString().slice(0, 10) + '.jsonl'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 3000)
}
function TrajectoryDetails({ label }: { label: TrajectoryLabel }) {
  const tr = useT()
  const [focused, focus] = useState(false)
  const turns = trainingTurns(label.steps)
  const marks = new Map(label.marks?.map((m) => [m.turn, m]))
  const flags = turns.filter(({ turn }) => marks.get(turn)?.key || marks.get(turn)?.verdict === 'issue')
  const first = turns.find(({ turn }) => marks.get(turn)?.verdict === 'issue')
  const roles = { user: '客户', assistant: '智能体回复', operator: '坐席', system: '系统反馈' }
  return (
    <>
      <div className="ta-row">
        {label.outcome && <b>{tr(outcomeNames[label.outcome])}</b>}
        <span>
          {tr('已复核轮次')} {marks.size} / {turns.length}
        </span>
        {first && (
          <span>
            {tr('首个问题轮次')} · {first.turn}
          </span>
        )}
        {flags.length > 0 && flags.length < turns.length && (
          <button type="button" className="btn sm" aria-pressed={focused} onClick={() => focus(!focused)}>
            {tr(focused ? '显示完整轨迹' : '只看问题轮和关键轮')}
          </button>
        )}
      </div>
      {(focused ? flags : turns).map(({ turn, prompt, replies }) => {
        const mark = marks.get(turn)
        return (
          <section key={turn} className="ta-review">
            <div className="ta-row">
              <strong>
                {tr('轮次')} {turn}
              </strong>
              <span className={mark?.verdict === 'issue' ? 'ta-issue' : 'tag'}>
                {tr(mark ? verdictNames[mark.verdict] : '本轮未评')}
              </span>
              {mark?.key && <b>{tr('关键轮')}</b>}
              {mark?.issue && <b>{tr(issueNames[mark.issue])}</b>}
            </div>
            {[{ role: 'user' as const, text: prompt }, ...replies].map((message, i) => (
              <p key={i} className="ta-wrap">
                <small>{tr(roles[message.role])} · </small>
                {message.text}
              </p>
            ))}
            {mark?.correction && (
              <blockquote className="ta-preferred">
                <b>{tr('建议回复')}</b>
                <br />
                {mark.correction}
              </blockquote>
            )}
            {mark?.note && (
              <p className="ta-wrap">
                <small>{tr('单轮备注')} · </small>
                {mark.note}
              </p>
            )}
          </section>
        )
      })}
    </>
  )
}
function LabelDetails({ record }: { record: TrainingRecord }) {
  const tr = useT()
  const { label } = record
  const verdict = { a: 'A 更好', b: 'B 更好', tie: '同样好', neither: '都不合格' }
  const relative = label.kind === 'grpo' ? relativeRewards(label.responses.map((r) => r.reward)) : []
  return (
    <>
      <div className="ta-row">
        <span className="tag">{tr(kinds[label.kind][0])}</span>
        {'score' in label && (
          <b>
            {tr(label.kind === 'trajectory' ? '最终得分' : '质量评分')} {label.score} / 100
          </b>
        )}
        {label.kind === 'pairwise' && <b>{tr(verdict[label.choice])}</b>}
        {label.kind === 'dimensions' &&
          label.dimensions.map((d) => (
            <b key={d.name}>
              {d.name} {d.score} / 5
            </b>
          ))}
        {label.kind === 'ppo' && (
          <b>
            {tr('奖励值')} {label.reward}
          </b>
        )}
      </div>
      {label.kind !== 'trajectory' && <b className="ta-wrap">{record.prompt}</b>}
      {'policy' in label && (
        <small>
          {tr('采样策略')} · {label.policy}
          <br />
          {tr('采样 ID')} · {label.rolloutId}
        </small>
      )}
      {'response' in label && <blockquote>{label.response}</blockquote>}
      {label.kind === 'pairwise' &&
        (['a', 'b'] as const).map((key) => (
          <blockquote key={key} className={label.choice === key ? 'ta-preferred' : ''}>
            <b>{key.toUpperCase()} · </b>
            {label[key]}
          </blockquote>
        ))}
      {label.kind === 'listwise' &&
        label.responses.map((response, i) => (
          <blockquote key={i}>
            <b>{i + 1} · </b>
            {response}
          </blockquote>
        ))}
      {label.kind === 'grpo' &&
        label.responses.map((r, i) => (
          <blockquote key={i}>
            <b>
              {String.fromCharCode(65 + i)} · {tr('奖励值')} {r.reward} · {tr('组内相对奖励')} {relative[i]}
            </b>
            <br />
            {r.response}
          </blockquote>
        ))}
      {label.kind === 'trajectory' && <TrajectoryDetails label={label} />}
      {record.task && <TaskDetails task={record.task} evidence={record.taskEvidence} />}
      {record.tts && (
        <section className="ta-review">
          <b>
            {tr('TTS 拟人度听评')} · {record.tts.voice}
          </b>
          <small className="ta-wrap">
            {record.tts.preset
              ? [tr('标注人所选模型'), record.tts.preset.provider, record.tts.preset.model].join(' · ')
              : tr('未关联音色模型')}
          </small>
          <p className="ta-wrap">{record.tts.transcript}</p>
          <div className="ta-row">
            {(['naturalness', 'emotion', 'pauses', 'pace', 'pronunciation'] as const).map((k, i) => (
              <span className="tag" key={k}>
                {tr(['拟人度', '情绪', '停顿', '语速', '发音'][i])} {record.tts![k]} / 5
              </span>
            ))}
          </div>
          <p>{record.tts.issues.map(tr).join(' · ')}</p>
          <small className="ta-wrap">
            {tr(record.tts.mix ? ambienceScenes[record.tts.mix.scene] : '原声')}
            {record.tts.mix && ' ' + record.tts.mix.gainDb + ' dB'} · {record.tts.clipId}
          </small>
        </section>
      )}
      {record.note && <p className="ta-wrap">{record.note}</p>}
    </>
  )
}
type Props = {
  board: TrainingBoard
  user: PageProps['user']
  reload: () => void
  onRemoved: (id: string) => void
  onEdit: (row: TrainingRecord) => void
}
export function TrainingLibrary({ board, user, reload, onEdit, onRemoved }: Props) {
  const tr = useT()
  const admin = user?.role === 'admin'
  const [scope, changeScope] = useState<TrainingScope>(board.rows[0]?.scope || 'manual')
  const [kind, changeKind] = useState('')
  const [author, changeAuthor] = useState('')
  const [query, search] = useState('')
  const [format, choose] = useState<TrainingFormat>(kinds[board.rows[0]?.kind || 'sft'][3])
  const [page, jump] = useState(0)
  const [ids, select] = useState<string[]>([])
  const [busy, wait] = useState(false)
  const [detail, open] = useState<TrainingRecord>()
  const [remove, ask] = useState<TrainingMeta>()
  const [error, warn] = useState('')
  const [preview, show] = useState<TrainingExport>()
  const scoped = board.rows.filter(
    (r) =>
      r.scope === scope &&
      (!kind || kind === r.kind) &&
      (!query.trim() || r.preview.toLowerCase().includes(query.trim().toLowerCase())),
  )
  const people = new Map<string, { name: string; n: number }>()
  for (const r of scoped) {
    const p = people.get(r.reviewer)
    if (p) p.n++
    else people.set(r.reviewer, { name: r.author, n: 1 })
  }
  const rows = scoped.filter((r) => !author || r.reviewer === author)
  const selected = rows.filter((r) => ids.includes(r.id))
  const current = rows.slice(page * 20, page * 20 + 20)
  const maxPage = Math.max(0, Math.ceil(rows.length / 20) - 1)
  function reset() {
    select([])
    jump(0)
    warn('')
    show(undefined)
  }
  function run(fn: () => Promise<void>) {
    if (busy) return
    wait(true)
    warn('')
    void fn()
      .catch((e) => warn(e.message))
      .finally(() => wait(false))
  }
  const exportData = () =>
    run(async () => {
      const payload = await api<TrainingExport>('/training/export', { records: selected.map(refOf), format })
      show(payload)
    })
  return (
    <div className="ta-library panel">
      <div className="ta-row ta-between">
        <h2>
          {tr('标注记录')}{' '}
          <small>
            {board.rows.length} / {board.limit}
          </small>
        </h2>
        <button
          className="btn sm"
          disabled={busy}
          onClick={() => {
            reset()
            reload()
          }}
        >
          <RefreshCw size={14} />
          {tr('刷新')}
        </button>
      </div>
      <fieldset className="ta-filter" disabled={busy}>
        <select
          aria-label={tr('数据来源')}
          value={scope}
          onChange={(e) => {
            reset()
            changeScope(e.target.value as TrainingScope)
            changeAuthor('')
          }}
        >
          {Object.entries(scopes).map(([k, name]) => (
            <option key={k} value={k}>
              {tr(name)} · {board.rows.filter((x) => x.scope === k).length}
            </option>
          ))}
        </select>
        <select
          aria-label={tr('标注类型')}
          value={kind}
          onChange={(e) => {
            reset()
            changeKind(e.target.value)
            changeAuthor('')
            if (e.target.value) choose(kinds[e.target.value as TrainingMeta['kind']][3])
          }}
        >
          <option value="">{tr('全部类型')}</option>
          {kindKeys.map((k) => (
            <option key={k} value={k}>
              {tr(kinds[k][0])}
            </option>
          ))}
        </select>
        <select
          aria-label={tr('标注人员')}
          value={author}
          onChange={(e) => {
            reset()
            changeAuthor(e.target.value)
          }}
        >
          <option value="">
            {tr('全部标注员')} · {scoped.length}
          </option>
          {Array.from(people, ([id, p]) => (
            <option key={id} value={id}>
              {p.name} · {p.n}
            </option>
          ))}
        </select>
        <input
          aria-label={tr('搜索原话摘要')}
          type="search"
          value={query}
          placeholder={tr('搜索原话摘要')}
          onChange={(e) => {
            reset()
            search(e.target.value)
            changeAuthor('')
          }}
        />
      </fieldset>
      {admin && (
        <div className="ta-row ta-export">
          <button
            className="btn sm"
            disabled={busy || !rows.length}
            onClick={() => select(selected.length ? [] : rows.slice(0, 100).map((x) => x.id))}
          >
            {tr(selected.length ? '取消全选' : rows.length > 100 ? '选择前 100 条' : '全选')}
          </button>
          <span className="ta-count" aria-live="polite">
            {tr('已选')} <b key={selected.length}>{selected.length}</b> / 100
          </span>
          <select
            aria-label={tr('导出格式')}
            disabled={busy}
            value={format}
            onChange={(e) => choose(e.target.value as TrainingFormat)}
          >
            {Object.entries(formats).map(([key, v]) => (
              <option key={key} value={key}>
                {tr(v)}
              </option>
            ))}
          </select>
          <button className="btn primary sm" disabled={!selected.length || busy} onClick={exportData}>
            <Download size={15} />
            {tr('预览导出')}
          </button>
        </div>
      )}
      {error && !remove && (
        <p className="ta-error" role="alert">
          {tr(error)}
        </p>
      )}
      {!rows.length ? (
        <Empty>{tr('当前来源和条件下还没有标注')}</Empty>
      ) : (
        current.map((row) => (
          <div className="ta-line" key={row.id} data-checked={admin && ids.includes(row.id)}>
            {admin && (
              <input
                type="checkbox"
                checked={ids.includes(row.id)}
                aria-label={tr('选择记录') + ' ' + row.preview}
                disabled={busy || (!ids.includes(row.id) && ids.length >= 100)}
                onChange={(e) =>
                  select(e.target.checked ? [...ids, row.id] : ids.filter((x) => x !== row.id))
                }
              />
            )}
            <button
              className="ta-summary"
              disabled={busy}
              onClick={() => run(async () => open(await api<TrainingRecord>('/training/' + row.id)))}
            >
              <span className="tag">{tr(kinds[row.kind][0])}</span>
              <b className="ellipsis">{row.preview}</b>
              <small>
                {row.author} · v{row.revision} · {time(row.updatedAt)}
              </small>
              <ArrowUpRight size={14} />
            </button>
            {(admin || user?.id === row.reviewer) && (
              <button
                className="icon-btn"
                title={tr('删除标注')}
                aria-label={tr('删除标注') + ' ' + row.preview}
                disabled={busy}
                onClick={() => {
                  warn('')
                  ask(row)
                }}
              >
                <Trash2 size={15} />
              </button>
            )}
          </div>
        ))
      )}
      <div className="ta-row ta-pages">
        <small>
          {rows.length} {tr('条记录')}
        </small>
        <button className="btn sm" disabled={!page || busy} onClick={() => jump(page - 1)}>
          {tr('上一页')}
        </button>
        {page + 1} / {maxPage + 1}
        <button className="btn sm" disabled={page >= maxPage || busy} onClick={() => jump(page + 1)}>
          {tr('下一页')}
        </button>
      </div>
      {detail && (
        <Modal title={tr('标注详情')} width={700} onClose={() => open(undefined)}>
          <div className="ta-pop">
            <small>
              {detail.author} · v{detail.revision} · {tr(scopes[detail.scope])}
            </small>
            <LabelDetails record={detail} />
            {detail.reviewer === user?.id && (
              <button className="btn primary" onClick={() => onEdit(detail)}>
                {tr('修订标注')}
              </button>
            )}
          </div>
        </Modal>
      )}
      {remove && (
        <Modal
          title={tr('删除标注')}
          onClose={() => {
            if (!busy) ask(undefined)
          }}
        >
          <div className="ta-pop">
            <p>{remove.preview}</p>
            <small>{tr('删除后无法恢复，不影响原会话或评测记录。')}</small>
            {error && <p role="alert">{tr(error)}</p>}
            <button
              className="btn danger"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await api('/training/remove', refOf(remove))
                  onRemoved(remove.id)
                  ask(undefined)
                  reset()
                  reload()
                })
              }
            >
              {tr('确认删除')}
            </button>
          </div>
        </Modal>
      )}
      {preview && (
        <Modal title={tr('预览导出')} width={760} onClose={() => show(undefined)}>
          <div className="ta-pop">
            <b>
              {tr(formats[format])} · {tr(scopes[scope])}
            </b>
            <div>
              {tr('采用标注')} {preview.used}　{tr('跳过')} {preview.skipped}　JSONL {preview.count}{' '}
              {tr('行')}
            </div>
            <small>{tr('跳过不相容的类型。RM 和 DPO 会跳过未分胜负的判断，将排序展开为全部偏好对。')}</small>
            {preview.count > 0 && (
              <>
                <small>{tr('仅预览前 3 行。下载前请核对原文中的个人信息和授权范围。')}</small>
                <pre>{preview.jsonl.split('\n', 3).join('\n')}</pre>
                <button className="btn primary" onClick={() => download(preview.jsonl, format, scope)}>
                  <Download size={15} />
                  {tr('下载 JSONL')}
                </button>
              </>
            )}
          </div>
        </Modal>
      )}
    </div>
  )
}
