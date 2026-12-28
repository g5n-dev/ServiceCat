import { useT } from './i18n'
import { useEffect, useRef, useState } from 'react'
import { Download, FileText, LoaderCircle, Paperclip, X } from 'lucide-react'
import type { Attachment } from '../shared'
import { apiRoot, Modal, toast } from './ui'
import './attachments.css'

const types: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
}
const accepted = [...new Set(Object.values(types)), ...Object.keys(types).map((key) => '.' + key)].join(',')
const help = '支持 PNG、JPG、WebP、TXT、CSV 和 Markdown，每个文件不超过 2 MB，最多 3 个'
const previewLimit = 32 * 1024

function fileType(file: File) {
  // Browser MIME mappings for CSV and Markdown vary by operating system.
  const extension = file.name.split('.').at(-1)?.toLowerCase() || ''
  if (Object.values(types).includes(file.type)) return file.type
  if (
    !file.type ||
    (extension === 'csv' && file.type === 'application/vnd.ms-excel') ||
    file.type === 'text/x-markdown'
  )
    return Object.hasOwn(types, extension) ? types[extension] : ''
  return ''
}

export function encodeFiles(files: File[], tr: ReturnType<typeof useT> = (text) => text) {
  return Promise.all(
    files.map(
      (file) =>
        new Promise<Attachment>((resolve, reject) => {
          const reader = new FileReader()
          const mime = fileType(file)
          const error = () => reject(new Error(tr('无法读取「') + file.name + tr('」，请移除后重新选择。')))
          reader.onerror = error
          reader.onabort = error
          reader.onload = () => resolve({ name: file.name, mime, url: String(reader.result) })
          reader.readAsDataURL(file.slice(0, file.size, mime))
        }),
    ),
  )
}

type DraftProps = { files: File[]; change: (files: File[]) => void; disabled: boolean }
export function AttachmentPicker({ files, change, disabled }: DraftProps) {
  const tr = useT()
  const input = useRef<HTMLInputElement>(null)
  function choose(list: FileList | null) {
    const additions = Array.from(list || [])
    if (!additions.length) return
    if (files.length + additions.length > 3) return toast(tr('每条消息最多添加 3 个附件'), 'warning')
    for (const file of additions) {
      if (!fileType(file)) return toast(tr('不支持此文件类型。') + ' ' + tr(help), 'warning')
      if (!file.size) return toast(tr('无法发送空文件'), 'warning')
      if (file.size > 2 * 1024 * 1024) return toast(tr('单个附件不能超过 2 MB'), 'warning')
      if (file.name.length > 255) return toast(tr('文件名过长，请将名称缩短至 255 个字符以内'), 'warning')
    }
    change([...files, ...additions])
  }
  return (
    <>
      <input
        hidden
        multiple
        type="file"
        accept={accepted}
        ref={input}
        disabled={disabled}
        onChange={(e) => {
          choose(e.target.files)
          e.target.value = ''
        }}
      />
      <button
        type="button"
        className="af-picker icon-btn"
        aria-label={tr('添加附件')}
        title={tr('添加附件')}
        aria-description={tr(help)}
        disabled={disabled || files.length >= 3}
        onClick={() => input.current?.click()}
      >
        <Paperclip size={18} />
      </button>
    </>
  )
}

function SourceImage({ file }: { file: File | Attachment }) {
  const [src, set] = useState('')
  useEffect(() => {
    if (!(file instanceof File)) return
    const url = URL.createObjectURL(file)
    set(url)
    return () => URL.revokeObjectURL(url)
  }, [file])
  const url = file instanceof File ? src : file.url
  return url ? <img src={url} alt={file.name} loading="lazy" decoding="async" /> : null
}

function image(file: File | Attachment) {
  return (file instanceof File ? fileType(file) : file.mime).startsWith('image/')
}

function Preview({ file, close }: { file: File | Attachment; close: () => void }) {
  const tr = useT()
  const [sample, set] = useState<{ text: string; truncated: boolean }>()
  const [error, warn] = useState('')
  useEffect(() => {
    if (image(file)) return
    const controller = new AbortController()
    async function read() {
      let data: Blob
      if (file instanceof File) data = file
      else {
        const response = await fetch(file.url, { signal: controller.signal, mode: 'same-origin' })
        if (!response.ok) throw new Error()
        data = await response.blob()
      }
      const text = await data.slice(0, previewLimit).text()
      if (!controller.signal.aborted) set({ text, truncated: data.size > previewLimit })
    }
    void read().catch(() => {
      if (!controller.signal.aborted) warn(tr('预览失败，请检查网络或重新登录。'))
    })
    return () => controller.abort()
  }, [file])
  return (
    <Modal title={tr('附件预览')} width={600} onClose={close}>
      <div className="af-preview">
        <div>
          <strong>{file.name}</strong>
          {!(file instanceof File) && (
            <a className="btn sm" href={file.url} download={file.name}>
              <Download size={14} />
              {tr('下载')}
            </a>
          )}
        </div>
        {image(file) ? (
          <SourceImage file={file} />
        ) : error ? (
          <span role="alert" className="danger">
            {error}
          </span>
        ) : sample ? (
          <>
            <pre>{sample.text}</pre>
            {sample.truncated && <span className="muted">{tr('仅预览前 32 KB 内容')}</span>}
          </>
        ) : (
          <span role="status">
            <LoaderCircle size={15} className="spin" /> {tr('正在读取…')}
          </span>
        )}
      </div>
    </Modal>
  )
}

function FileEntry({
  file,
  remove,
  disabled,
}: {
  file: File | Attachment
  remove?: () => void
  disabled?: boolean
}) {
  const tr = useT()
  const [open, show] = useState(false)
  const local = file instanceof File
  return (
    <div className="af-file">
      <button
        type="button"
        className="af-open"
        onClick={() => show(true)}
        title={tr('预览 ') + file.name}
        aria-label={tr('预览 ') + file.name}
      >
        {image(file) ? (
          <SourceImage file={file} />
        ) : (
          <span className="af-icon">
            <FileText size={19} />
          </span>
        )}
        <span className="af-name">
          <span className="ellipsis">{file.name}</span>
          <span>
            {local
              ? file.size < 1024
                ? file.size + ' B'
                : Math.ceil(file.size / 1024) + ' KB'
              : tr('点击预览')}
          </span>
        </span>
      </button>
      {local ? (
        <button
          type="button"
          className="af-action"
          aria-label={tr('移除 ') + file.name}
          disabled={disabled}
          onClick={remove}
        >
          <X size={16} />
        </button>
      ) : (
        <a
          className="af-action"
          download={file.name}
          href={file.url}
          title={tr('下载 ') + file.name}
          aria-label={file.name}
        >
          <Download size={16} />
        </a>
      )}
      {open && <Preview file={file} close={() => show(false)} />}
    </div>
  )
}

export function AttachmentDraft({ files, change, disabled }: DraftProps) {
  const tr = useT()
  if (!files.length) return null
  return (
    <div className="af-drafts" role="group" aria-label={tr('待发送附件')}>
      {files.map((file, i) => (
        <FileEntry
          file={file}
          key={i + ':' + file.name}
          disabled={disabled}
          remove={() => change(files.filter((_, n) => n !== i))}
        />
      ))}
    </div>
  )
}

export function MessageAttachments({ files }: { files?: Attachment[] }) {
  const tr = useT()
  if (!files?.length) return null
  return (
    <div className="af-sent">
      {files.map((file) =>
        file.url.startsWith(apiRoot + '/sessions/') ? (
          <FileEntry key={file.url} file={file} />
        ) : (
          <span key={file.name} className="muted">
            {tr('附件不可用')}
          </span>
        ),
      )}
    </div>
  )
}
