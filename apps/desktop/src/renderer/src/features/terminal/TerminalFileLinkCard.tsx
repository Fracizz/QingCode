// 终端文件链接的操作卡片（借鉴 orca 的链接操作浮层）：鼠标停在文件链接（如 Claude Code 的 `[Image #1]`、
// 正文里的 path:line 或已确认存在的路径）上片刻，或直接单击链接时出现。显示完整路径与复制按钮，
// 列出可用操作：应用内打开（HTML 为预览）、用默认程序打开（远程目标先下载）、在网页预览中运行、在文件管理器中显示。
import { Copy, Download, ExternalLink, Eye, FileText, FolderOpen, Globe } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { isHtmlPath, t } from '@qn/codex-client'
import { floatSurface } from '../../components/primitives'
import { IconButton } from '../../components/ui'
import { copyText } from '../../lib/clipboard'
import { cn } from '../../lib/cn'
import { isWebWorkbench } from '../../lib/webWorkbench'
import { useTargets } from '../../store/targets'
import type { TerminalFileLinkAction } from './terminalFileLinkActions'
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

/**
 * 卡片显示状态的纯逻辑：单击（pinned）立即显示并固定，固定期间忽略悬停与离开；
 * 悬停与离开交给调用方延时处理。返回 undefined 表示交给延时。
 */
export function nextFileLinkHover(
  current: TerminalFileLinkHover | null,
  next: TerminalFileLinkHover | null,
): TerminalFileLinkHover | null | undefined {
  if (next?.pinned) return next
  if (current?.pinned) return current
  return undefined
}

/** 订阅终端链接悬停与单击，带进入、离开延时；鼠标在卡片上时保持显示。 */
export function useFileLinkHover() {
  const [hover, setHover] = useState<TerminalFileLinkHover | null>(null)
  const current = useRef<TerminalFileLinkHover | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const overCard = useRef(false)
  const show = (value: TerminalFileLinkHover | null) => {
    current.current = value
    setHover(value)
  }
  const schedule = (next: TerminalFileLinkHover | null) => {
    const immediate = nextFileLinkHover(current.current, next)
    if (immediate !== undefined) {
      clearTimeout(timer.current)
      if (immediate !== current.current) show(immediate)
      return
    }
    clearTimeout(timer.current)
    if (next) timer.current = setTimeout(() => show(next), ENTER_DELAY_MS)
    else timer.current = setTimeout(() => { if (!overCard.current) show(null) }, LEAVE_DELAY_MS)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  const close = useCallback(() => {
    clearTimeout(timer.current)
    overCard.current = false
    current.current = null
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
        if (!current.current?.pinned) schedule(null)
      },
    },
  }
}

function revealLabel(platform: string | undefined): string {
  if (platform === 'darwin') return t('在访达中显示')
  if (platform === 'win32') return t('在文件资源管理器中显示')
  return t('在文件管理器中显示')
}

function actionRow(action: TerminalFileLinkAction, html: boolean, platform: string | undefined) {
  const isMac = platform === 'darwin'
  const open = isMac ? t('⌘ + 单击') : t('Ctrl + 单击')
  const system = isMac ? t('⇧⌘ + 单击') : t('Shift + Ctrl + 单击')
  const rows: Record<TerminalFileLinkAction, { icon: ReactNode; label: string; hint?: string }> = {
    open: { icon: <FileText size={14} />, label: t('打开文件'), hint: open },
    preview: { icon: <Eye size={14} />, label: t('在应用内预览'), hint: open },
    run: { icon: <Globe size={14} />, label: t('在网页预览中运行') },
    system: { icon: <ExternalLink size={14} />, label: html ? t('在默认浏览器中打开') : t('用默认程序打开'), hint: system },
    download: { icon: <Download size={14} />, label: isWebWorkbench() ? t('下载') : t('下载到本机并打开…'), hint: system },
    reveal: { icon: <FolderOpen size={14} />, label: revealLabel(platform) },
  }
  return rows[action]
}

export function TerminalFileLinkCard({ hover, actions, onAction, onClose, cardProps }: {
  hover: TerminalFileLinkHover
  actions: readonly TerminalFileLinkAction[]
  onAction: (action: TerminalFileLinkAction) => void
  onClose: () => void
  cardProps: { onMouseEnter: () => void; onMouseLeave: () => void }
}) {
  const card = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const platform = window.qn?.platform
  const { location } = hover
  const display = location.line ? `${location.path}:${location.line}${location.column ? `:${location.column}` : ''}` : location.path
  const html = isHtmlPath(location.path)

  useLayoutEffect(() => {
    const element = card.current
    if (!element) return
    const rect = element.getBoundingClientRect()
    setPosition(fileLinkCardPosition(hover, rect, { width: window.innerWidth, height: window.innerHeight }))
  }, [hover])

  // 滚动或按 Esc 时收起，避免卡片停在已移走的链接旁；单击弹出的卡片在点击别处时收起。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    const onPointerDown = (event: MouseEvent) => {
      if (!(event.target instanceof Node) || !card.current?.contains(event.target)) onClose()
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('wheel', onClose, { passive: true, capture: true })
    if (hover.pinned) window.addEventListener('mousedown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('wheel', onClose, true)
      window.removeEventListener('mousedown', onPointerDown, true)
    }
  }, [onClose, hover.pinned])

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
      {actions.map((action) => {
        const row = actionRow(action, html, platform)
        return (
          <button key={action} type="button"
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start text-ui-sm text-qn-text outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
            onClick={() => {
              onClose()
              onAction(action)
            }}>
            <span className="shrink-0 text-qn-muted" aria-hidden>{row.icon}</span>
            <span className="flex-1">{row.label}</span>
            {row.hint && <span className="text-ui-xs text-qn-muted">{row.hint}</span>}
          </button>
        )
      })}
    </div>,
    document.body,
  )
}
