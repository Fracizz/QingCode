import { useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react'
import { ContextMenu } from 'radix-ui'
import { ClipboardPaste, Copy, LockKeyhole, MessageSquarePlus, ScanText, Scissors } from 'lucide-react'
import { EditorView } from '@codemirror/view'
import { Transaction } from '@codemirror/state'
import { t } from '@qn/codex-client'
import { useSetting } from '../../settings/settingsStore'
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from '../../../components/primitives'
import { copyText } from '../../../lib/clipboard'
import { cn } from '../../../lib/cn'
import { useTargets } from '../../../store/targets'
import { readOnlyLabel, readOnlyReason } from '../editModel'
import { loadedLabel } from '../filesModel'
import type { Tab } from '../filesModel'
import { useHeadText } from '../useHeadText'
import { showLineChanges } from './changeGutter'
import { createEditorState, readOnlyExtension } from './extensions'
import { loadLanguageForPath } from './languages'
import { lineChanges } from './lineChanges'
import {
  getEditorState,
  languageCompartment,
  putEditorState,
  readOnlyCompartment,
  setEditorHooks,
  syncDocument,
} from './stateCache'

/** 停止输入这么久后再重算改动标记，期间标记随编辑移动。 */
const CHANGES_DELAY_MS = 250

type Props = {
  viewRef: RefObject<EditorView | null>
  tab: Tab
  onChange: (text: string) => void
  onSave: () => void
  onLoadMore: () => void
  onShowChanges: () => void
  referencePath?: string
  onAddReference: (reference: string) => boolean
  onCopyReference: (reference: string) => void
  className?: string
}

/**
 * 受控文档但保留每个标签自己的 EditorState：切换标签时销毁 DOM、缓存 state，
 * 回来时连同撤销栈、选区一起恢复；外部重载用整篇替换，滚动位置不动。
 */
export function CodeEditor({ viewRef, tab, onChange, onSave, onLoadMore, onShowChanges, referencePath, onAddReference, onCopyReference, className }: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState<{ tabId: string; selection: string; reference: string | null } | null>(null)
  const addedToChat = useRef(false)
  const editOnClose = useRef<((view: EditorView) => void) | null>(null)
  const fontSize = useSetting((settings) => settings.general.editorFontSize)
  const fontFamily = useSetting((settings) => settings.general.editorFontFamily)
  const jumped = useRef<string | null>(null)
  const reason = readOnlyReason(tab)
  const readOnly = reason !== null
  const headText = useHeadText(tab)

  // 缓存 state 里的扩展只能动态取 hooks，否则切回旧标签会调到创建时那个标签的回调。
  setEditorHooks({ onChange, onSave, onShowChanges })

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const state = getEditorState(tab.id) ?? createEditorState(tab.content, readOnly, tab.path)
    const view = new EditorView({ state, parent: host })
    viewRef.current = view

    let alive = true
    void loadLanguageForPath(tab.path).then((language) => {
      if (!alive || viewRef.current !== view) return
      view.dispatch({ effects: languageCompartment.reconfigure(language) })
    })

    return () => {
      alive = false
      putEditorState(tab.id, view.state)
      view.destroy()
      if (viewRef.current === view) viewRef.current = null
    }
    // 只在标签切换时重建视图；其余变化通过 compartment / 事务同步。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id])

  useEffect(() => viewRef.current?.requestMeasure(), [fontSize, fontFamily])

  useEffect(() => {
    const view = viewRef.current
    if (view) view.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtension(readOnly)) })
  }, [readOnly, tab.id])

  useEffect(() => {
    const view = viewRef.current
    if (view) syncDocument(view, tab.content)
  }, [tab.content, tab.id])

  useEffect(() => {
    // 读取基准期间保留原有标记，切换标签和刷新时不闪。
    if (headText === undefined) return
    const update = () => {
      const view = viewRef.current
      if (!view) return
      const { state } = view
      showLineChanges(view, headText === null ? [] : lineChanges(state.toText(headText), state.doc))
    }
    if (!tab.dirty) {
      update()
      return
    }
    const timer = setTimeout(update, CHANGES_DELAY_MS)
    return () => clearTimeout(timer)
  }, [viewRef, headText, tab.content, tab.dirty, tab.id])

  useEffect(() => {
    const line = tab.line
    if (!line) return
    const key = tab.locationRequestId ?? `${tab.id}:${line}:${tab.column ?? ''}`
    if (jumped.current === key) return
    const view = viewRef.current
    if (!view) return
    const target = view.state.doc.line(Math.min(Math.max(line, 1), view.state.doc.lines))
    const pos = Math.min(target.from + Math.max(0, (tab.column ?? 1) - 1), target.to)
    jumped.current = key
    view.dispatch({
      selection: { anchor: pos },
      scrollIntoView: true,
      annotations: [Transaction.addToHistory.of(false)],
    })
  }, [tab.id, tab.locationRequestId, tab.line, tab.column, tab.content])

  const captureMenu = (event: MouseEvent<HTMLDivElement>) => {
    const view = viewRef.current
    if (!view?.scrollDOM.contains(event.target as Node)) {
      // 查找和替换输入框使用通用编辑菜单，见 EditMenu。
      event.stopPropagation()
      return
    }

    addedToChat.current = false
    editOnClose.current = null
    const { state } = view
    const { doc, selection } = state
    const ranges = selection.ranges.filter((range) => !range.empty)
    let reference: string | null = null
    if (referencePath && doc.length > 0) {
      const selected = selection.main.empty ? ranges[0] : selection.main
      if (selected) {
        const start = doc.lineAt(selected.from).number
        // 选区终点不包含在选区内，停在下一行行首时仍只引用上一行。
        const end = doc.lineAt(selected.to - 1).number
        reference = start === end ? `${referencePath}#L${start}` : `${referencePath}#L${start}-L${end}`
      } else if (event.button !== 2 && event.clientX === 0 && event.clientY === 0) {
        reference = `${referencePath}#L${doc.lineAt(selection.main.head).number}`
      } else {
        const height = event.clientY - view.documentTop
        const block = view.lineBlockAtHeight(height)
        if (height >= block.top && height < block.bottom) {
          reference = `${referencePath}#L${doc.lineAt(block.from).number}`
        }
      }
    }
    setMenu({
      tabId: tab.id,
      selection: ranges.map(({ from, to }) => state.sliceDoc(from, to)).join(state.lineBreak),
      reference,
    })
  }
  const activeMenu = menu?.tabId === tab.id ? menu : null
  const reference = activeMenu?.reference
  const selection = activeMenu?.selection

  return (
    <div className={cn('relative flex min-h-0 flex-1 flex-col', className)}>
      <ContextMenu.Root onOpenChange={(open) => { if (!open) setMenu(null) }}>
        <ContextMenu.Trigger asChild>
          <div ref={hostRef} onContextMenuCapture={captureMenu} className="qn-editor-host qn-code-page min-h-0 flex-1 overflow-hidden bg-qn-code" />
        </ContextMenu.Trigger>
        <ContextMenuContent aria-label={t('文件内容操作')} onCloseAutoFocus={(event) => {
          // 添加成功后焦点已移到对话，关闭菜单时不恢复编辑器焦点。
          if (addedToChat.current) event.preventDefault()
          const edit = editOnClose.current
          const view = viewRef.current
          editOnClose.current = null
          if (!edit || !view) return
          // 剪切和粘贴作用于当前焦点，等菜单释放焦点后再执行。
          event.preventDefault()
          view.focus()
          edit(view)
        }}>
          <ContextMenuItem icon={<MessageSquarePlus size={14} />} disabled={!reference} onSelect={() => {
            if (reference) addedToChat.current = onAddReference(reference)
          }}>{t('添加到对话')}</ContextMenuItem>
          <ContextMenuItem icon={<Copy size={14} />} disabled={!reference} onSelect={() => {
            if (reference) onCopyReference(reference)
          }}>{t('复制引用')}</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem icon={<Copy size={14} />} disabled={!selection} onSelect={() => {
            if (selection) void copyText(selection)
          }}>{t('复制选中文字')}</ContextMenuItem>
          {!readOnly && <>
            <ContextMenuItem icon={<Scissors size={14} />} disabled={!selection} onSelect={() => {
              editOnClose.current = () => { document.execCommand('cut') }
            }}>{t('剪切')}</ContextMenuItem>
            <ContextMenuItem icon={<ClipboardPaste size={14} />} disabled={!window.qn?.paste} onSelect={() => {
              editOnClose.current = () => { void window.qn.paste?.().catch(() => useTargets.setState({ notice: t('粘贴失败') })) }
            }}>{t('粘贴')}</ContextMenuItem>
          </>}
          <ContextMenuItem icon={<ScanText size={14} />} onSelect={() => {
            editOnClose.current = (view) => view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } })
          }}>{t('全选')}</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu.Root>
      {readOnly && (
        <div className="pointer-events-none absolute right-3 top-2 inline-flex items-center gap-1 rounded-md bg-qn-panel/90 px-1.5 py-0.5 text-ui-xs text-qn-muted">
          <LockKeyhole size={11} />
          {t('只读 · {reason}', { reason: readOnlyLabel(reason) })}
        </div>
      )}
      {tab.truncated && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-qn-border px-3 py-1.5 text-ui-sm text-qn-muted">
          <span>{t('{label} · 只读', { label: loadedLabel(tab.loadedBytes) })}</span>
          <button
            type="button"
            className="rounded-md px-2 py-0.5 text-qn-accent hover:bg-qn-hover disabled:opacity-50"
            disabled={tab.busy}
            onClick={onLoadMore}
          >
            {tab.busy ? t('加载中…') : t('加载更多')}
          </button>
        </div>
      )}
    </div>
  )
}
