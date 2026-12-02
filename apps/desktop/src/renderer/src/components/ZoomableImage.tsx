import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode, type Ref, type SyntheticEvent } from 'react'
import { Minus, Plus } from 'lucide-react'
import { t } from '@qn/codex-client'
import { cn } from '../lib/cn'
import { IconButton } from './ui'

const ZOOM_LEVELS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4]
const MIN_ZOOM = ZOOM_LEVELS[0]!
const MAX_ZOOM = ZOOM_LEVELS.at(-1)!
// 每像素滚动量对应的指数缩放系数：鼠标一格（约 100px）约 ±22%，触控板捏合的小增量自然连续。
const WHEEL_ZOOM_SPEED = 0.002
const WHEEL_DELTA_LIMIT = 120
const PAN_THRESHOLD = 4
const ZOOM_MODE_CLASS = 'qn-press h-6 whitespace-nowrap rounded-md px-2 text-ui-xs text-qn-muted outline-none hover:bg-qn-hover hover:text-qn-text focus-visible:ring-1 focus-visible:ring-qn-outline-hover aria-pressed:bg-qn-segment-thumb aria-pressed:font-semibold aria-pressed:text-qn-segment-text'
const FIT_WIDTH = 'calc(100cqw - 2 * var(--qn-image-gutter))'
const FIT_HEIGHT = 'calc(100cqh - 2 * var(--qn-image-gutter))'

function clampZoom(zoom: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom))
}

// 按钮仍按常用档位跳转；连续缩放后从当前值找下一个档位。
function nextZoomLevel(zoom: number, direction: -1 | 1): number {
  const epsilon = 0.001
  return direction > 0
    ? ZOOM_LEVELS.find((level) => level > zoom + epsilon) ?? MAX_ZOOM
    : ZOOM_LEVELS.findLast((level) => level < zoom - epsilon) ?? MIN_ZOOM
}

function wheelDeltaPixels(event: WheelEvent): number {
  const scale = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 400 : 1
  return Math.max(-WHEEL_DELTA_LIMIT, Math.min(WHEEL_DELTA_LIMIT, event.deltaY * scale))
}

export function ZoomableImage({ src, alt, className, viewportClassName, imageRef, onImageLoad, allowOriginalSize, onBlankClick, actions }: {
  src: string
  alt: string
  className?: string
  viewportClassName?: string
  imageRef?: Ref<HTMLImageElement>
  onImageLoad?: (event: SyntheticEvent<HTMLImageElement>) => void
  allowOriginalSize?: boolean
  onBlankClick?: () => void
  actions?: ReactNode
}) {
  const [zoom, setZoom] = useState(1)
  const [originalSize, setOriginalSize] = useState(false)
  const [svgSize, setSvgSize] = useState<{ src: string; width: number; height: number }>()
  const viewportRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const zoomRef = useRef(1)
  const pan = useRef<{ pointerId: number; x: number; y: number } | null>(null)
  const didPan = useRef(false)

  const setImageRef = (node: HTMLImageElement | null) => {
    imgRef.current = node
    if (typeof imageRef === 'function') imageRef(node)
    else if (imageRef) (imageRef as { current: HTMLImageElement | null }).current = node
  }

  // 直接写 DOM 并同步修正滚动位置，让锚点（光标或视口中心）下的像素保持不动；React 状态只用于显示百分比。
  const applyZoomRef = useRef((next: number, anchor?: { x: number, y: number }) => {
    const viewport = viewportRef.current
    const img = imgRef.current
    const value = clampZoom(next)
    if (!viewport || !img || value === zoomRef.current) return
    const box = viewport.getBoundingClientRect()
    const x = anchor?.x ?? box.left + box.width / 2
    const y = anchor?.y ?? box.top + box.height / 2
    const before = img.getBoundingClientRect()
    const fx = before.width ? Math.max(0, Math.min(1, (x - before.left) / before.width)) : 0.5
    const fy = before.height ? Math.max(0, Math.min(1, (y - before.top) / before.height)) : 0.5
    img.style.zoom = String(value)
    zoomRef.current = value
    const after = img.getBoundingClientRect()
    viewport.scrollLeft += after.left + fx * after.width - x
    viewport.scrollTop += after.top + fy * after.height - y
    setZoom(value)
  })
  const applyZoom = applyZoomRef.current

  useEffect(() => {
    const viewport = viewportRef.current!
    let pendingDelta = 0
    let anchor = { x: 0, y: 0 }
    let frame = 0
    const flush = () => {
      frame = 0
      const delta = pendingDelta
      pendingDelta = 0
      applyZoom(zoomRef.current * Math.exp(-delta * WHEEL_ZOOM_SPEED), anchor)
    }
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || event.deltaY === 0) return
      event.preventDefault()
      // 同一帧内的多个滚轮事件合并为一次布局，触控板高频事件也不会掉帧。
      pendingDelta += wheelDeltaPixels(event)
      anchor = { x: event.clientX, y: event.clientY }
      if (!frame) frame = requestAnimationFrame(flush)
    }
    // 用非被动监听拦截 Ctrl 滚轮的默认页面缩放，普通滚轮继续滚动画布。
    viewport.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      viewport.removeEventListener('wheel', onWheel)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [applyZoom])

  function reset(original: boolean) {
    setOriginalSize(original)
    zoomRef.current = 1
    setZoom(1)
  }

  function startPan(event: PointerEvent<HTMLImageElement>) {
    if (event.button !== 0) return
    didPan.current = false
    if (event.pointerType !== 'mouse') return
    const viewport = viewportRef.current!
    if (viewport.scrollWidth <= viewport.clientWidth && viewport.scrollHeight <= viewport.clientHeight) return
    pan.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
    // 在图片外松开也能结束拖动，同时让点击留在图片上，避免触发弹窗的空白关闭。
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function movePan(event: PointerEvent<HTMLImageElement>) {
    const gesture = pan.current
    if (gesture?.pointerId !== event.pointerId || !(event.buttons & 1)) return
    const dx = event.clientX - gesture.x
    const dy = event.clientY - gesture.y
    // 保留轻微移动下的单击。开始拖动后用增量滚动，碰到边缘也能立即往回拖。
    if (!didPan.current && Math.max(Math.abs(dx), Math.abs(dy)) < PAN_THRESHOLD) return
    const viewport = viewportRef.current!
    viewport.scrollLeft -= dx
    viewport.scrollTop -= dy
    gesture.x = event.clientX
    gesture.y = event.clientY
    didPan.current = true
  }

  const isFit = Math.abs(zoom - 1) < 0.001
  let svgWidth: string | number | undefined
  if (svgSize?.src === src) {
    const { width, height } = svgSize
    svgWidth = originalSize ? width : `min(${width}px, ${FIT_WIDTH}, calc(${FIT_HEIGHT} * ${width / height}))`
  }

  const handleImageLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const { naturalWidth: width, naturalHeight: height } = event.currentTarget
    // 只有 viewBox 的 SVG 在自动宽度的容器中会缩成 0，用浏览器算出的尺寸作为预览基准。
    if (/^data:image\/svg\+xml[;,]/i.test(src) && width > 0 && height > 0) setSvgSize({ src, width, height })
    onImageLoad?.(event)
  }

  const blankClick = (event: MouseEvent<HTMLElement>) => {
    if (event.target === event.currentTarget) onBlankClick?.()
  }

  return (
    <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', className)}>
      <div ref={viewportRef} className={cn('qn-scroll flex min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain [--qn-image-gutter:1rem] [container-type:size] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-qn-outline-hover', viewportClassName)}
        tabIndex={0} aria-label={t('图片查看区域')} role="region" onClick={blankClick}>
        <div className="m-auto shrink-0 p-(--qn-image-gutter)" onClick={blankClick}>
          {/* CSS zoom 参与布局，放大后可以滚到图片的四条边。适应窗口时给描边留出空间。 */}
          <img ref={setImageRef} src={src} alt={alt} loading="lazy" draggable={false} onLoad={handleImageLoad}
            className={cn(
              'block h-auto w-auto select-none rounded-sm shadow-[var(--qn-card-shadow)] outline outline-qn-border-strong',
              originalSize ? 'max-h-none max-w-none'
                : 'max-h-[calc(100cqh-2*var(--qn-image-gutter))] max-w-[calc(100cqw-2*var(--qn-image-gutter))]',
              allowOriginalSize && 'cursor-default hover:outline-qn-outline-hover',
            )}
            style={{ zoom, width: svgWidth }}
            onPointerDown={startPan} onPointerMove={movePan}
            onLostPointerCapture={(event) => { if (pan.current?.pointerId === event.pointerId) pan.current = null }}
            onClick={allowOriginalSize ? () => { if (!didPan.current) reset(!originalSize) } : undefined} />
        </div>
      </div>
      {/* 只有图片区域参与滚动，缩放与翻页始终可用。 */}
      <div className="flex shrink-0 flex-wrap items-center justify-center gap-x-4 gap-y-1 border-t border-qn-border bg-qn-panel px-2 py-1.5">
        <div role="group" aria-label={t('图片缩放')} className="flex flex-wrap items-center justify-center gap-0.5 rounded-lg bg-qn-segment-track p-0.5">
          <IconButton label={t('缩小')} tooltip={false} data-qn-tip={t('缩小（Ctrl + 滚轮向下）')} disabled={zoom <= MIN_ZOOM}
            size="sm" className="hover:bg-qn-segment-thumb" onClick={() => applyZoom(nextZoomLevel(zoomRef.current, -1))}>
            <Minus size={14} aria-hidden />
          </IconButton>
          <output className="min-w-9 text-center text-ui-xs font-medium text-qn-muted tabular-nums">{Math.round(zoom * 100)}%</output>
          <IconButton label={t('放大')} tooltip={false} data-qn-tip={t('放大（Ctrl + 滚轮向上）')} disabled={zoom >= MAX_ZOOM}
            size="sm" className="hover:bg-qn-segment-thumb" onClick={() => applyZoom(nextZoomLevel(zoomRef.current, 1))}>
            <Plus size={14} aria-hidden />
          </IconButton>
          <button type="button" className={ZOOM_MODE_CLASS}
            aria-pressed={!originalSize && isFit} onClick={() => reset(false)}>
            {t('适应窗口')}
          </button>
          {allowOriginalSize && (
            <button type="button" className={ZOOM_MODE_CLASS}
              aria-pressed={originalSize && isFit} onClick={() => reset(true)}>
              {t('原始尺寸')}
            </button>
          )}
        </div>
        {actions}
      </div>
    </div>
  )
}
