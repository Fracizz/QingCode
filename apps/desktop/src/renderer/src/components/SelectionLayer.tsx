import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  type UIEvent,
} from 'react'
import { flushSync } from 'react-dom'
import { CornerDownLeft, MessageSquarePlus, PanelRightOpen } from 'lucide-react'
import { t } from '@qn/codex-client'
import {
  captureSelection,
  clearDomSelection,
  selectionPosition,
  type SelectionSnapshot,
  type ToolbarPosition,
} from '../lib/selection'
import { PreserveReplySelection } from './PreserveReplySelection'
import { cn } from '../lib/cn'
import { annotationKeyAction } from '../features/browserPreview/previewModel'
import { SEND_KEY_BINDINGS } from '../features/settings/settingsModel'
import { useSetting } from '../features/settings/settingsStore'

const annotationHighlightName = 'qn-chat-annotation'
type ActiveSelection = { snapshot: SelectionSnapshot; position: ToolbarPosition }

const inToolbar = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest('[data-qn-selection]') !== null

/** Shows Enter as an icon, keeping any modifier as text, e.g. `Ctrl+↵`. */
function ShortcutHint({ shortcut, className }: { shortcut: string; className?: string }) {
  return (
    <span aria-hidden className={cn('inline-flex items-center text-ui-sm', className)}>
      {shortcut.replace('Enter', '')}<CornerDownLeft size={12} />
    </span>
  )
}

export function SelectionLayer({
  children,
  label,
  onAdd,
  onSend,
  onSide,
  onScroll,
  className = '',
  showSideAction = true,
  containerRef,
  layoutKey,
}: {
  children: ReactNode
  label?: string
  onAdd: (quote: string, comment: string) => void
  /** Submits the chat draft right after the annotation is added. Without it, annotations can only be saved. */
  onSend?: () => void
  onSide?: (quote: string, itemId?: string) => void
  onScroll?: (event: UIEvent<HTMLDivElement>) => void
  className?: string
  showSideAction?: boolean
  containerRef?: RefObject<HTMLDivElement | null>
  layoutKey?: string
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState<ActiveSelection | null>(null)
  const [commenting, setCommenting] = useState(false)
  const [comment, setComment] = useState('')
  const sendKey = useSetting((settings) => settings.general.sendKey)
  const keys = SEND_KEY_BINDINGS[sendKey]
  const snapshot = active?.snapshot
  const commentRange = commenting ? snapshot?.range : undefined
  // Read by document listeners, which must not be rebuilt on every keystroke.
  const keepTyped = useRef(() => {})
  useLayoutEffect(() => {
    keepTyped.current = () => {
      if (commenting && snapshot && comment.trim()) onAdd(snapshot.text, comment.trim())
    }
  })

  useLayoutEffect(() => {
    const registry = globalThis.CSS?.highlights
    if (!registry || !commentRange) return

    // 只在输入评论时标出原文，引用完成后不保留。主对话和侧聊共用样式，关闭其中一处时只移除它自己的选区。
    const highlight = registry.get(annotationHighlightName) ?? new Highlight()
    highlight.add(commentRange)
    registry.set(annotationHighlightName, highlight)
    return () => {
      highlight.delete(commentRange)
      if (highlight.size === 0) registry.delete(annotationHighlightName)
    }
  }, [commentRange])

  const dismiss = useCallback((clearBrowserSelection = true) => {
    setActive(null)
    setCommenting(false)
    setComment('')
    if (clearBrowserSelection && rootRef.current) clearDomSelection(rootRef.current)
  }, [])

  useLayoutEffect(() => {
    dismiss()
  }, [layoutKey, dismiss])

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root || !snapshot) return
    const document = root.ownerDocument
    let frame = 0
    const refresh = () => {
      frame = 0
      const position = selectionPosition(root, snapshot, commenting)
      if (!position) {
        keepTyped.current()
        dismiss(false)
        return
      }
      setActive((current) => {
        if (!current || current.snapshot !== snapshot) return current
        const previous = current.position
        return previous.top === position.top && previous.left === position.left && previous.above === position.above
          ? current : { snapshot, position }
      })
    }
    const scheduleRefresh = () => {
      if (frame === 0) frame = requestAnimationFrame(refresh)
    }
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || inToolbar(event.target)) return
      // Clicking away keeps a typed note in the draft. Only Cancel and Escape discard it.
      keepTyped.current()
      dismiss(!event.shiftKey)
    }
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) dismiss()
    }

    // 流式正文、折叠详情和滚动都可能在工具条打开时改变选区的位置。
    const mutations = new MutationObserver((records) => {
      if (records.some(({ target }) => !inToolbar(target instanceof Element ? target : target.parentElement))) {
        scheduleRefresh()
      }
    })
    mutations.observe(root, {
      subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['open', 'hidden', 'class', 'style'],
    })
    const resize = new ResizeObserver(scheduleRefresh)
    resize.observe(root)
    root.addEventListener('scroll', scheduleRefresh, true)
    document.addEventListener('selectionchange', scheduleRefresh)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onEscape)
    return () => {
      cancelAnimationFrame(frame)
      mutations.disconnect()
      resize.disconnect()
      root.removeEventListener('scroll', scheduleRefresh, true)
      document.removeEventListener('selectionchange', scheduleRefresh)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onEscape)
    }
  }, [snapshot, commenting, dismiss])

  const onMouseUp = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button === 0 && !inToolbar(event.target)) showToolbar()
  }

  const showToolbar = () => {
    const root = rootRef.current
    const snapshot = root && captureSelection(root)
    const position = root && snapshot && selectionPosition(root, snapshot, false)
    if (!snapshot || !position) return
    setActive({ snapshot, position })
    setCommenting(false)
    setComment('')
  }

  const withSelection = (action: (snapshot: SelectionSnapshot, root: HTMLDivElement) => void) => {
    const root = rootRef.current
    if (root && snapshot && selectionPosition(root, snapshot, commenting)) action(snapshot, root)
    else dismiss(false)
  }

  const confirm = (send = false) => withSelection((snapshot) => {
    // The composer submits what it last rendered, so the new annotation must be committed first.
    flushSync(() => {
      onAdd(snapshot.text, comment.trim())
      dismiss()
    })
    if (send) onSend?.()
  })

  const openSide = () => withSelection((snapshot) => {
    onSide?.(snapshot.text, snapshot.itemId)
    dismiss()
  })

  const commentKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = event.nativeEvent.isComposing || event.keyCode === 229
    if (event.key === 'Escape' && !composing) {
      event.preventDefault()
      dismiss()
      return
    }
    const action = annotationKeyAction(event, sendKey, composing)
    if (!action) return
    event.preventDefault()
    if (action === 'newline') {
      const area = event.currentTarget
      area.setRangeText('\n', area.selectionStart, area.selectionEnd, 'end')
      setComment(area.value)
    } else if (!event.repeat && (action === 'confirm' || onSend)) {
      confirm(action === 'submitAll')
    }
  }

  return (
    <div
      ref={(node) => {
        rootRef.current = node
        if (containerRef) containerRef.current = node
      }}
      role={label ? 'region' : undefined}
      aria-label={label}
      tabIndex={label ? 0 : undefined}
      className={`qn-chat-selection relative ${className}`}
      onMouseUp={onMouseUp}
      onClickCapture={(event) => {
        // Chromium 在链接上拖选后仍会派发 click。保留单击和键盘打开链接的行为。
        if (!event.detail || !(event.target instanceof Element)) return
        const link = event.target.closest('a[href]')
        const selection = link?.ownerDocument.getSelection()
        if (link && selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(link)) {
          event.preventDefault()
          event.stopPropagation()
        }
      }}
      onContextMenu={(event) => {
        // 触屏长按选字不产生 mouseup，改在长按菜单出现时显示工具条。
        if ((event.nativeEvent as PointerEvent).pointerType === 'touch' && !inToolbar(event.target)) showToolbar()
      }}
      onScroll={onScroll}
    >
      {active && (
        <div
          data-qn-selection
          className={cn('absolute z-30 select-none', commenting && 'w-[min(400px,calc(100%-16px))]')}
          style={{
            top: active.position.top,
            left: active.position.left,
            transform: active.position.above ? 'translateY(-100%)' : undefined,
          }}
        >
        <div className={cn('qn-pop qn-surface-float qn-chat-float',
          commenting ? 'qn-annotation-card grid gap-1.5 p-2' : 'flex items-center gap-1 p-1 text-ui-sm')}>
          {!commenting ? (
            <>
              <button
                type="button"
                className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 hover:bg-qn-hover"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => withSelection((snapshot, root) => {
                  const position = selectionPosition(root, snapshot, true)
                  if (position) setActive({ snapshot, position })
                  setCommenting(true)
                  clearDomSelection(root)
                })}
              >
                <MessageSquarePlus size={14} /> {t('批注')}
              </button>
              {showSideAction && (
                <button
                  type="button"
                  className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 hover:bg-qn-hover"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={openSide}
                >
                  <PanelRightOpen size={14} /> {t('在侧边聊天中提问')}
                </button>
              )}
            </>
          ) : (
            <>
              <textarea
                autoFocus
                rows={3}
                className="qn-scroll block max-h-36 min-h-18 w-full resize-none select-text bg-transparent px-2 py-1.5 text-ui leading-5 text-qn-text outline-none [field-sizing:content] placeholder:text-qn-muted"
                aria-label={t('批注')}
                placeholder={t('添加批注（可选）…')}
                value={comment}
                onChange={(event) => setComment(event.target.value)}
                onKeyDown={commentKeyDown}
              />
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <button type="button" className="qn-button-subtle qn-button-quiet" onClick={() => dismiss()}>{t('取消')}</button>
                <button type="button" className="qn-button inline-flex items-center gap-2"
                  onClick={() => confirm()}>
                  {t('保存')}<ShortcutHint shortcut={keys.send} />
                </button>
                {onSend && (
                  <button type="button" className="qn-button-subtle inline-flex items-center gap-2" onClick={() => confirm(true)}>
                    {t('发送')}<ShortcutHint shortcut={keys.alternate} className="text-qn-muted" />
                  </button>
                )}
              </div>
            </>
          )}
        </div>
        </div>
      )}
      <PreserveReplySelection rootRef={rootRef} snapshot={snapshot} commenting={commenting}>
        {children}
      </PreserveReplySelection>
    </div>
  )
}
