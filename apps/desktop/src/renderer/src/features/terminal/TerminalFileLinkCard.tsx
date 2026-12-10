// 终端文件链接的悬停卡片：鼠标停在文件链接（如 Claude Code 的 `[Image #1]`、正文里的 path:line）上时，
// 显示完整路径、复制按钮和「打开文件」，单击即可打开，不必记住 Ctrl+单击。
import { Copy, FileText } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { t, type FileLocation } from '@qn/codex-client'
import { floatSurface } from '../../components/primitives'
import { IconButton } from '../../components/ui'
import { copyText } from '../../lib/clipboard'
import { cn } from '../../lib/cn'
import { useTargets } from '../../store/targets'
import type { TerminalFileLinkHover } from './terminalSession'

/** 离开链接后保留一会儿，让鼠标能移进卡片。 */
const LEAVE_DELAY_MS = 250
/** 悬停片刻再出现，避免划过输出时卡片闪烁。 */
const ENTER_DELAY_MS = 350
const CARD_GAP = 14
const VIEWPORT_PADDING = 8

/** 卡片位置的纯逻辑：默认在指针下方，放不下时翻到上方，并夹在视口内。 */
export function fileLinkCardPosition(
  pointer: { x: number; y: number },
  card: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  const maxLeft = Math.max(VIEWPORT_PADDING, viewport.width - card.width - VIEWPORT_PADDING)
  const left = Math.min(Math.max(VIEWPORT_PADDING, pointer.x - 16), maxLeft)
  const below = pointer.y + CARD_GAP
  const top = below + card.height <= viewport.height - VIEWPORT_PADDING
    ? below
    : Math.max(VIEWPORT_PADDING, pointer.y - CARD_GAP - card.height)
  return { left, top }
}

/** 订阅终端链接悬停，带进入、离开延时；鼠标在卡片上时保持显示。 */
export function useFileLinkHover() {
  const [hover, setHover] = useState<TerminalFileLinkHover | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const overCard = useRef(false)
  const schedule = (next: TerminalFileLinkHover | null) => {
    clearTimeout(timer.current)
    if (next) timer.current = setTimeout(() => setHover(next), ENTER_DELAY_MS)
    else timer.current = setTimeout(() => { if (!overCard.current) setHover(null) }, LEAVE_DELAY_MS)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  const close = useCallback(() => {
    clearTimeout(timer.current)
    overCard.current = false
    setHover(null)
  }, [])
  return {
    hover,
    onLinkHover: schedule,
    close,
    cardProps: {
      onMouseEnter: () => {
        overCard.current = true
        clearTimeout(timer.current)
      },
      onMouseLeave: () => {
        overCard.current = false
        schedule(null)
      },
    },
  }
}

export function TerminalFileLinkCard({ hover, onOpen, onClose, cardProps }: {
  hover: TerminalFileLinkHover
  onOpen: (location: FileLocation) => void
  onClose: () => void
  cardProps: { onMouseEnter: () => void; onMouseLeave: () => void }
}) {
  const card = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const isMac = window.qn?.platform === 'darwin'
  const { location } = hover
  const display = location.line ? `${location.path}:${location.line}${location.column ? `:${location.column}` : ''}` : location.path

  useLayoutEffect(() => {
    const element = card.current
    if (!element) return
    const rect = element.getBoundingClientRect()
    setPosition(fileLinkCardPosition(hover, rect, { width: window.innerWidth, height: window.innerHeight }))
  }, [hover])

  // 滚动或按 Esc 时收起，避免卡片停在已移走的链接旁。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('wheel', onClose, { passive: true, capture: true })
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('wheel', onClose, true)
    }
  }, [onClose])

  const copyPath = async () => {
    useTargets.setState({ notice: await copyText(location.path) ? t('已复制') : t('复制失败') })
  }

  return createPortal(
    <div ref={card} role="dialog" aria-label={t('终端文件链接')} {...cardProps}
      className={cn(floatSurface, 'fixed w-[min(26rem,calc(100vw-16px))] rounded-xl p-1', !position && 'invisible')}
      style={position ?? { left: 0, top: 0 }}>
      <div className="flex items-start gap-1 px-2 pb-1 pt-1.5">
        <span className="min-w-0 flex-1 break-all font-mono text-ui-xs text-qn-text [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2] overflow-hidden"
          data-qn-tip={display}>{display}</span>
        <IconButton size="sm" label={t('复制路径')} onClick={() => void copyPath()}>
          <Copy size={13} />
        </IconButton>
      </div>
      <button type="button"
        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start text-ui-sm text-qn-text outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
        onClick={() => {
          onClose()
          onOpen(location)
        }}>
        <FileText size={14} className="shrink-0 text-qn-muted" />
        <span className="flex-1">{t('打开文件')}</span>
        <span className="text-ui-xs text-qn-muted">{isMac ? t('⌘ + 单击') : t('Ctrl + 单击')}</span>
      </button>
    </div>,
    document.body,
  )
}
