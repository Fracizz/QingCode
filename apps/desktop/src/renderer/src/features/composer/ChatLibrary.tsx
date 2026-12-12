import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, BookMarked, ChevronLeft, ChevronRight, Copy, Library, Plus, Quote, Trash2, X } from 'lucide-react'
import {
  joinDraftQuotes, libraryReplies, libraryStorageKey, readChatLibrary, reviseLibraryEntry, t, updateChatLibrary,
  type ItemView, type LibraryEntry, type LibraryKind, type LibraryScope, type LibraryVersion,
} from '@qn/codex-client'
import { copyText } from '../../lib/clipboard'
import './chatLibrary.css'

type Props = LibraryScope & {
  items: readonly ItemView[]
  onInsert?: (text: string) => void
  onCopy?: (text: string, from: HTMLElement) => Promise<boolean>
  registerBackHandler?: (back: () => void) => () => void
  className?: string
}

export function ChatLibrary(props: Props) {
  const storageKey = libraryStorageKey(props)
  // 切换配对电脑或项目立即卸载对话框，避免前一项目的正文随输入框迁移。
  return storageKey ? <LibraryButton key={storageKey} {...props} storageKey={storageKey} /> : null
}

function LibraryButton(props: Props & { storageKey: string }) {
  const [open, setOpen] = useState(false)
  const label = t('项目记忆与产物')
  return <>
    <button className={props.className ?? 'qn-library-trigger'} type="button" aria-label={label} data-qn-tip={label}
      aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(true)}><Library size={17} aria-hidden /></button>
    {open && createPortal(<LibraryDialog {...props} close={() => setOpen(false)} />, document.body)}
  </>
}

type Draft = { entry: LibraryEntry; version: number; title: string; text: string }

function LibraryDialog({ storageKey, items, onInsert, onCopy = copyText, registerBackHandler, close }: Props & {
  storageKey: string
  close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [entries, setEntries] = useState(() => {
    try { return readChatLibrary(localStorage, storageKey) } catch { return null }
  })
  const [kind, setKind] = useState<LibraryKind>('memory')
  const [search, setSearch] = useState('')
  const [showReplies, setShowReplies] = useState(false)
  const [draft, setDraft] = useState<Draft>()
  const [confirm, setConfirm] = useState<'remove' | 'discard' | 'close'>()
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const current = draft?.entry.versions[draft.version]
  const dirty = draft && (draft.title !== (current?.title ?? '') || draft.text !== (current?.text ?? ''))
  const saved = !!draft?.entry.versions.length
  const old = !!draft?.version
  const needle = search.trim().toLowerCase()
  const visible = entries?.filter(({ kind: k, versions }) => k === kind &&
    (!needle || versions[0]!.title.toLowerCase().includes(needle) || versions[0]!.text.toLowerCase().includes(needle)))

  function edit(entry: LibraryEntry, version = 0, reply = '') {
    const source = entry.versions[version]
    setDraft({ entry, version, title: source?.title ?? reply.trim().split('\n')[0]!.slice(0, 60), text: source?.text ?? reply })
    setCopied(false)
    setShowReplies(false)
    setError('')
  }

  function back(exit = false) {
    if (confirm) setConfirm(undefined)
    else if (dirty) setConfirm(exit ? 'close' : 'discard')
    else if (exit) close()
    else if (showReplies) setShowReplies(false)
    else if (draft) {
      setDraft(undefined)
      setError('')
    } else close()
  }

  const backRef = useRef(back)
  backRef.current = back
  useEffect(() => registerBackHandler?.(() => backRef.current()), [registerBackHandler])
  useLayoutEffect(() => {
    const node = dialog.current!
    if (node.showModal) node.showModal()
    else node.open = true
    return () => node.close?.()
  }, [])

  function commit(next?: LibraryEntry) {
    setConfirm(undefined)
    try {
      const updated = updateChatLibrary(localStorage, storageKey, saved ? draft?.entry : undefined, next)
      if (!updated) {
        setError(t('这条资料已在其他窗口更改。请复制修改内容，重新打开后再保存。'))
        return
      }
      setEntries(updated)
      setError('')
      setSearch('')
      if (next) edit(next)
      else setDraft(undefined)
    } catch {
      setError(t('本地保存失败。请检查可用空间和存储权限，再重试。'))
    }
  }

  function save() {
    if (!draft) return
    const version: LibraryVersion = { title: draft.title, text: draft.text, time: Date.now() }
    const next = reviseLibraryEntry(draft.entry, version)
    if (next !== draft.entry) commit(next)
  }

  function newEntry(reply?: string) {
    const id = crypto.getRandomValues(new Uint32Array(4)).join('-')
    edit({ kind, id, versions: [] }, 0, reply)
  }

  const title = kind === 'memory' ? t('项目记忆') : t('项目产物')
  const replies = showReplies ? libraryReplies(items) : []
  const latest = draft?.entry.versions[0]
  const canSave = draft?.title.trim() && draft.text.trim() &&
    (latest?.title !== draft.title.trim() || latest?.text !== draft.text)

  return (
    <dialog ref={dialog} className="qn-chat-library qn-no-drag" aria-label={t('项目记忆与产物')}
      onCancel={(event) => { event.preventDefault(); back() }}
      onClick={(event) => { event.stopPropagation(); if (event.target === event.currentTarget) back(true) }}
      onKeyDown={(event) => event.stopPropagation()}>
      <div className="qn-library-body">
        <header>
          {(draft || showReplies) && <button type="button" aria-label={t('返回')} onClick={() => back()}><ArrowLeft size={18} /></button>}
          <strong>{showReplies ? t('从已加载的回复选择') : draft ? title : t('项目记忆与产物')}</strong>
          <button type="button" aria-label={t('关闭')} onClick={() => back(true)}><X size={18} /></button>
        </header>
        {confirm ? <div className="qn-library-confirm" role="alert">
          <p>{confirm === 'remove' ? t('删除这条资料及其全部版本？') : t('放弃未保存的修改？')}</p>
          <footer>
            <button type="button" onClick={() => setConfirm(undefined)}>{t('取消')}</button>
            <button type="button" className="qn-library-remove" onClick={() => {
              if (confirm === 'remove') commit()
              else if (confirm === 'close') close()
              else { setConfirm(undefined); setDraft(undefined); setError('') }
            }}>{confirm === 'remove' ? t('确认删除') : t('放弃修改')}</button>
          </footer>
        </div> : entries === null ? <p role="alert">{t('无法读取本地资料。请检查存储权限，原始数据未修改。')}</p>
          : showReplies ? <div className="qn-library-list">
            {replies.map((item) => <button type="button" key={item.id} onClick={() => newEntry(item.text)}>
              <span>{item.text.slice(0, 180)}</span>
            </button>)}
          </div> : draft ? <>
            {current && <div className="qn-library-row">
              {kind === 'artifact' && <>
                <button type="button" aria-label={t('上一个版本')} disabled={dirty || draft.version + 1 >= draft.entry.versions.length}
                  onClick={() => edit(draft.entry, draft.version + 1)}><ChevronLeft size={16} /></button>
                <span>{t('版本 {n} / {total}', { n: draft.entry.versions.length - draft.version, total: draft.entry.versions.length })}</span>
                <button type="button" aria-label={t('下一个版本')} disabled={dirty || !old}
                  onClick={() => edit(draft.entry, draft.version - 1)}><ChevronRight size={16} /></button>
              </>}
              <small>{new Date(current.time).toLocaleString()}</small>
            </div>}
            <input aria-label={t('资料标题')} placeholder={t('资料标题')} value={draft.title} maxLength={120}
              onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
            <textarea aria-label={t('资料正文')} placeholder={kind === 'memory' ? t('记录本项目的约定、偏好或决定') : t('粘贴代码、Markdown 或其他文本')}
              value={draft.text} onChange={(e) => { setCopied(false); setDraft({ ...draft, text: e.target.value }) }} />
            {error && <p role="alert">{error}</p>}
            <footer>
              {saved && <button type="button" className="qn-library-remove" aria-label={t('删除资料')} onClick={() => setConfirm('remove')}>
                <Trash2 size={16} /></button>}
              <button type="button" disabled={!draft.text} onClick={async (event) => {
                const ok = await onCopy(draft.text, event.currentTarget)
                setCopied(ok)
                if (!ok) setError(t('复制失败'))
              }}><Copy size={15} />{copied ? t('已复制') : t('复制')}</button>
              {onInsert && <button type="button" disabled={!draft.text.trim() || dirty} onClick={() => {
                onInsert(joinDraftQuotes([{ quote: draft.text, comment: '' }], '', []))
                close()
              }}><Quote size={15} />{t('引用到草稿')}</button>}
              <button type="button" disabled={!canSave} className="qn-library-primary" onClick={save}>
                {saved && kind === 'artifact' ? t('保存为新版本') : t('保存')}
              </button>
            </footer>
          </> : <>
            <p>{t('资料以明文保存在当前设备，仅供本项目的各个 Agent 手动引用。请勿保存密钥。')}</p>
            <div className="qn-library-row">
              <button type="button" aria-pressed={kind === 'memory'} onClick={() => { setKind('memory'); setSearch('') }}>{t('项目记忆')}</button>
              <button type="button" aria-pressed={kind === 'artifact'} onClick={() => { setKind('artifact'); setSearch('') }}>{t('项目产物')}</button>
            </div>
            <input value={search} onChange={(e) => setSearch(e.target.value)} aria-label={t('搜索标题或正文')} placeholder={t('搜索标题或正文')} />
            <div className="qn-library-list">
              {!visible?.length && <p>{needle ? t('没有匹配的资料') : t('尚无资料，可新建或从回复保存。')}</p>}
              {visible?.map((entry) => <button type="button" key={entry.id} onClick={() => edit(entry)}>
                <strong>{entry.versions[0]!.title}</strong>
                <span>{entry.versions[0]!.text.slice(0, 180)}</span>
                <small>{new Date(entry.versions[0]!.time).toLocaleString()}
                  {kind === 'artifact' && ' · ' + t('{count} 个版本', { count: entry.versions.length })}</small>
              </button>)}
            </div>
            <footer>
              <button type="button" disabled={!items.some((item) => item.kind === 'agent' && !item.streaming && item.text.trim())}
                onClick={() => setShowReplies(true)}><BookMarked size={16} />{t('从回复保存')}</button>
              <button type="button" className="qn-library-primary" onClick={() => newEntry()}><Plus size={16} />
                {kind === 'memory' ? t('新建记忆') : t('新建产物')}</button>
            </footer>
          </>}
      </div>
    </dialog>
  )
}
