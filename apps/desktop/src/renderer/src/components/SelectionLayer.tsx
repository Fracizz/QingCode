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
import { Check, MessageSquarePlus, PanelRightOpen, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import {
  captureSelection,
  clearDomSelection,
  selectionPosition,
  type SelectionSnapshot,
  type ToolbarPosition,
} from '../lib/selection'
import { PreserveReplySelection } from './PreserveReplySelection'
import { IconButton } from './ui'

const annotationHighlightName = 'qn-chat-annotation'
type ActiveSelection = { snapshot: SelectionSnapshot; position: ToolbarPosition }

const inToolbar = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest('[data-qn-selection]') !== null

export function SelectionLayer({
  children,
  label,
  onAdd,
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
  const snapshot = active?.snapshot
  const commentRange = commenting ? snapshot?.range : undefined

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
      if (event.button === 0 && !inToolbar(event.target)) dismiss(!event.shiftKey)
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

  const confirm = () => withSelection((snapshot) => {
    onAdd(snapshot.text, comment.trim())
    dismiss()
  })

  const openSide = () => withSelection((snapshot) => {
    onSide?.(snapshot.text, snapshot.itemId)
    dismiss()
  })

  const commentKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      confirm()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      dismiss()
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
          className="absolute z-30 select-none"
          style={{
            top: active.position.top,
            left: active.position.left,
            transform: active.position.above ? 'translateY(-100%)' : undefined,
          }}
        >
        <div className="qn-pop qn-surface-float qn-chat-float flex items-center gap-1 p-1 text-ui-sm">
          {!commenting ? (
            <>
              <button
                type="button"
                className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 hover:bg-qn-hover"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => withSelection((_, root) => {
                  setCommenting(true)
                  clearDomSelection(root)
                })}
              >
                <MessageSquarePlus size={13} /> {t('批注')}
              </button>
              {showSideAction && (
                <button
                  type="button"
                  className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 hover:bg-qn-hover"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={openSide}
                >
                  <PanelRightOpen size={13} /> {t('在侧边聊天中提问')}
                </button>
              )}
            </>
          ) : (
            <>
              <input
                autoFocus
                className="qn-input h-7 w-52 select-text px-2.5 py-0 text-ui-sm"
                aria-label={t('批注')}
                placeholder={t('写下批注，或直接回车引用')}
                value={comment}
                onChange={(event) => setComment(event.target.value)}
                onKeyDown={commentKeyDown}
              />
              <IconButton
                label={t('确认批注（Enter）')}
                className="h-7 w-7 text-qn-ok"
                onMouseDown={(event) => event.preventDefault()}
                onClick={confirm}
              >
                <Check size={14} />
              </IconButton>
              <IconButton
                label={t('取消（Esc）')}
                className="h-7 w-7"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => dismiss()}
              >
                <X size={14} />
              </IconButton>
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
