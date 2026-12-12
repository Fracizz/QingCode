import { ClipboardPaste, Copy, Eraser, GripHorizontal, Paperclip, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { t } from '@qn/codex-client'
import { IconButton } from '../../components/ui'
import { cn } from '../../lib/cn'
import { copyText } from '../../lib/clipboard'
import { appendComposerSeed, clampComposerRect, readComposerRect, saveComposerRect, type ComposerRect } from './terminalComposerModel'

// 草稿只在本次运行内按终端和会话保留，关闭面板不丢。
const drafts = new Map<string, string>()
// 已带入草稿的选区按终端和会话记下，面板因切换标签等原因重新挂载时不重复追加。
const appliedSeeds = new Map<string, number>()

export type ComposerSeed = { id: number; text: string }

export function TerminalComposer({ draftKey, seed, onClose, onFill, canFillMultiline, onAttach }: {
  draftKey: string
  /** 从右键菜单打开时终端里选中的文字，id 变化即追加一次 */
  seed?: ComposerSeed | null
  onClose: () => void
  /** 返回 false 表示终端当前不适合直接填入 */
  onFill: (text: string) => boolean
  canFillMultiline: () => boolean
  /** 上传附件并返回可插入的路径文本 */
  onAttach: (files: File[]) => Promise<string | null>
}) {
  const panel = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [text, setText] = useState(() => drafts.get(draftKey) ?? '')
  const [rect, setRect] = useState<ComposerRect>(readComposerRect)
  const [notice, setNotice] = useState<string | null>(null)
  const [attaching, setAttaching] = useState(false)
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    drafts.set(draftKey, text)
  }, [draftKey, text])
  useEffect(() => input.current?.focus(), [])
  useEffect(() => {
    if (!seed || appliedSeeds.get(draftKey) === seed.id) return
    appliedSeeds.set(draftKey, seed.id)
    setText((current) => appendComposerSeed(current, seed.text))
    // 光标放到末尾并滚到底，接着写补充说明。
    requestAnimationFrame(() => {
      const element = input.current
      if (!element) return
      element.focus()
      element.setSelectionRange(element.value.length, element.value.length)
      element.scrollTop = element.scrollHeight
    })
  }, [draftKey, seed])

  // 容器尺寸变化时把面板拉回可见范围。
  useLayoutEffect(() => {
    const parent = panel.current?.parentElement
    if (!parent) return
    const fit = () => setRect((current) => clampComposerRect(current, parent.clientWidth, parent.clientHeight))
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(parent)
    return () => observer.disconnect()
  }, [])

  // 用户拖动右下角调整大小后记下尺寸。
  useEffect(() => {
    const element = panel.current
    if (!element) return
    const observer = new ResizeObserver(() => {
      const width = Math.round(element.offsetWidth)
      const height = Math.round(element.offsetHeight)
      setRect((current) => current.width === width && current.height === height ? current : { ...current, width, height })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useEffect(() => saveComposerRect(rect), [rect])

  const startMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const parent = panel.current?.parentElement
    if (!parent) return
    event.preventDefault()
    const origin = { x: event.clientX, y: event.clientY, left: rect.x, top: rect.y }
    const target = event.currentTarget
    target.setPointerCapture(event.pointerId)
    const move = (next: PointerEvent) => setRect((current) => clampComposerRect({
      ...current, x: origin.left + next.clientX - origin.x, y: origin.top + next.clientY - origin.y,
    }, parent.clientWidth, parent.clientHeight))
    const end = () => {
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', end)
      target.removeEventListener('pointercancel', end)
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', end)
    target.addEventListener('pointercancel', end)
  }

  const insert = (value: string) => {
    const element = input.current
    const start = element?.selectionStart ?? text.length
    const end = element?.selectionEnd ?? text.length
    const before = text.slice(0, start)
    const spacer = before && !/\s$/.test(before) ? ' ' : ''
    const next = `${before}${spacer}${value}${text.slice(end)}`
    setText(next)
    requestAnimationFrame(() => {
      const caret = before.length + spacer.length + value.length
      input.current?.focus()
      input.current?.setSelectionRange(caret, caret)
    })
  }

  const attach = async (files: File[]) => {
    if (!files.length || attaching) return
    setAttaching(true)
    setNotice(null)
    try {
      const value = await onAttach(files)
      if (value) insert(value)
    } finally {
      setAttaching(false)
    }
  }

  const fill = () => {
    if (!text) return
    if (onFill(text)) {
      setNotice(null)
      return
    }
    setNotice(/[\r\n]/.test(text) && !canFillMultiline()
      ? t('终端当前程序未开启括号粘贴，多行内容会被逐行执行。请复制后在终端中手动粘贴。')
      : t('终端当前无法输入'))
  }

  const copy = async () => {
    setNotice(await copyText(text) ? t('已复制') : t('复制失败'))
  }

  return (
    <div
      ref={panel}
      role="dialog"
      aria-label={t('编辑长文本')}
      data-terminal-input
      className={cn('qn-surface-float absolute z-20 flex min-h-40 min-w-72 flex-col overflow-hidden rounded-lg border border-qn-border-strong bg-qn-float shadow-lg',
        dragging && 'outline-2 outline-qn-brand')}
      style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height, resize: 'both' }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          onClose()
        } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
          event.preventDefault()
          fill()
        }
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        event.stopPropagation()
        setDragging(true)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        if (!event.dataTransfer.files.length) return
        event.preventDefault()
        event.stopPropagation()
        setDragging(false)
        void attach(Array.from(event.dataTransfer.files))
      }}
    >
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-qn-border pl-2 pr-1">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch text-ui-sm text-qn-muted" onPointerDown={startMove}>
          <GripHorizontal size={13} aria-hidden />
          <span className="truncate">{t('编辑长文本')}</span>
        </div>
        <IconButton size="sm" label={t('添加附件')} disabled={attaching} onClick={() => picker.current?.click()}>
          <Paperclip size={13} />
        </IconButton>
        <IconButton size="sm" label={t('复制')} disabled={!text} onClick={() => void copy()}>
          <Copy size={13} />
        </IconButton>
        <IconButton size="sm" label={t('清空')} disabled={!text} onClick={() => setText('')}>
          <Eraser size={13} />
        </IconButton>
        <IconButton size="sm" label={t('关闭')} onClick={onClose}>
          <X size={13} />
        </IconButton>
      </div>
      <textarea
        ref={input}
        value={text}
        aria-label={t('长文本内容')}
        placeholder={t('在这里编辑要填入终端的内容，可拖入文件作为附件。')}
        spellCheck={false}
        className="qn-scroll min-h-0 flex-1 resize-none bg-transparent px-2.5 py-2 font-mono text-ui-sm text-qn-text outline-none placeholder:text-qn-muted"
        onChange={(event) => setText(event.target.value)}
      />
      {notice && <div className="shrink-0 border-t border-qn-border px-2.5 py-1.5 text-ui-xs text-qn-muted" role="status">{notice}</div>}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-qn-border px-2 py-1.5">
        <span className="truncate text-ui-xs text-qn-muted">{attaching ? t('正在上传附件…') : window.qn?.platform === 'darwin' ? t('⌘Enter 填入，不会自动发送') : t('Ctrl+Enter 填入，不会自动发送')}</span>
        <button type="button" className="qn-button flex items-center gap-1.5" disabled={!text} onClick={fill}>
          <ClipboardPaste size={13} aria-hidden />
          {t('填入终端')}
        </button>
      </div>
      <input ref={picker} type="file" multiple hidden onChange={(event) => {
        const files = Array.from(event.target.files ?? [])
        event.target.value = ''
        void attach(files)
      }} />
    </div>
  )
}
