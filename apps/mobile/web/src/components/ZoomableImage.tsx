import { t } from '@qn/codex-client'
import { Minus, Plus, Scan } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type TouchEvent } from 'react'
import { Button, Loading } from './ui'

const MIN_ZOOM = 25
const FIT_ZOOM = 100
const MAX_ZOOM = 400
const ZOOM_LEVELS = [MIN_ZOOM, 50, 75, FIT_ZOOM, 125, 150, 200, 300, MAX_ZOOM]

type Point = { x: number; y: number }
type Gesture =
  | { kind: 'swipe'; id: number; x: number; y: number }
  | { kind: 'pinch'; distance: number; percent: number; imagePoint: Point }
  | { kind: 'multi' }

type Zoom = { percent: number; anchor?: { midpoint: Point; imagePoint: Point } }

function pinchGeometry(touches: ArrayLike<Pick<Touch, 'clientX' | 'clientY'>>) {
  const first = touches[0]
  const second = touches[1]
  if (touches.length !== 2 || !first || !second) return null
  return {
    midpoint: { x: (first.clientX + second.clientX) / 2, y: (first.clientY + second.clientY) / 2 },
    distance: Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY),
  }
}

export function ZoomableImage({ src, alt, error, onBlankClick, onSwipe }: {
  src: string
  alt: string
  error: ReactNode
  onBlankClick?: () => void
  onSwipe?: (direction: -1 | 1) => void
}) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [zoom, setZoom] = useState<Zoom>({ percent: FIT_ZOOM })
  const stageRef = useRef<HTMLDivElement>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const gesture = useRef<Gesture | null>(null)
  // 适应窗口时横滑翻页，放大后横滑留给图片平移。
  const swipe = zoom.percent <= FIT_ZOOM ? onSwipe : undefined
  const smaller = ZOOM_LEVELS.filter((level) => level < zoom.percent).at(-1)
  const larger = ZOOM_LEVELS.find((level) => level > zoom.percent)

  useEffect(() => {
    const stage = stageRef.current
    if (!stage || status !== 'ready') return
    const move = (event: globalThis.TouchEvent) => {
      const start = gesture.current
      if (start?.kind !== 'pinch') return
      const pinch = pinchGeometry(event.touches)
      if (!pinch) return
      // 双指移动由预览处理，单指仍可原生滚动查看放大的图片。
      event.preventDefault()
      const percent = Math.round(start.percent * pinch.distance / start.distance)
      setZoom({
        percent: Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, percent)),
        anchor: { midpoint: pinch.midpoint, imagePoint: start.imagePoint },
      })
    }
    stage.addEventListener('touchmove', move, { passive: false })
    return () => stage.removeEventListener('touchmove', move)
  }, [status])

  useLayoutEffect(() => {
    const stage = stageRef.current
    const image = imageRef.current
    if (!zoom.anchor || !stage || !image) return
    const { midpoint, imagePoint } = zoom.anchor
    const rect = image.getBoundingClientRect()
    // 缩放改变布局后，让手指下方的图片位置尽量留在两指中间。
    stage.scrollLeft += rect.left + rect.width * imagePoint.x - midpoint.x
    stage.scrollTop += rect.top + rect.height * imagePoint.y - midpoint.y
  }, [zoom])

  function startTouch(event: TouchEvent<HTMLDivElement>) {
    const touch = event.touches[0]
    if (event.touches.length === 1 && touch) {
      gesture.current = swipe ? { kind: 'swipe', id: touch.identifier, x: touch.clientX, y: touch.clientY } : null
      return
    }
    gesture.current = { kind: 'multi' }
    const pinch = pinchGeometry(event.touches)
    const rect = imageRef.current?.getBoundingClientRect()
    if (status !== 'ready' || !pinch?.distance || !rect?.width || !rect.height) return
    gesture.current = { kind: 'pinch', distance: pinch.distance, percent: zoom.percent, imagePoint: {
      x: (pinch.midpoint.x - rect.left) / rect.width,
      y: (pinch.midpoint.y - rect.top) / rect.height,
    } }
  }

  function endTouch(event: TouchEvent<HTMLDivElement>) {
    const start = gesture.current
    if (!start) return
    gesture.current = event.touches.length > 0 ? { kind: 'multi' } : null
    if (start.kind !== 'swipe') {
      event.preventDefault()
      return
    }
    const last = event.changedTouches[0]
    if (!swipe || !last || event.touches.length !== 0 || last.identifier !== start.id) return
    const distance = last.clientX - start.x
    if (Math.abs(distance) < 48 || Math.abs(distance) <= Math.abs(last.clientY - start.y) * 1.25) return
    event.preventDefault()
    swipe(distance < 0 ? 1 : -1)
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div ref={stageRef} className="qn-scroll qn-image-stage"
        style={swipe ? { touchAction: 'pan-y' } : undefined}
        onTouchStart={startTouch} onTouchEnd={endTouch} onTouchCancel={(event) => {
          gesture.current = event.touches.length > 0 ? { kind: 'multi' } : null
        }}
        tabIndex={0} role="region" aria-label={t('图片查看区域')} onClick={(event) => {
          if (event.target === event.currentTarget) onBlankClick?.()
        }}>
        {/* 图片缩放参与布局，手机可直接滑动查看超出屏幕的部分。 */}
        <img ref={imageRef} src={src} alt={alt} draggable={false} decoding="async" hidden={status !== 'ready'}
          className="m-auto h-auto max-h-[100cqh] w-auto max-w-[100cqw] shrink-0"
          style={{ zoom: zoom.percent / 100 }} onLoad={() => setStatus('ready')} onError={() => setStatus('failed')} />
        {status === 'loading' && <div className="m-auto"><Loading text={t('正在加载图片…')} /></div>}
        {status === 'failed' && <div className="m-auto">{error}</div>}
      </div>
      {status === 'ready' && (
        <div role="group" aria-label={t('图片缩放')} className="qn-zoom-bar">
          <Button variant="ghost" aria-label={t('缩小')} className="size-11 p-0!" disabled={smaller === undefined}
            onClick={() => smaller !== undefined && setZoom({ percent: smaller })}>
            <Minus size={18} aria-hidden />
          </Button>
          <output className="min-w-10 text-center text-sm text-qn-muted tabular-nums">{zoom.percent}%</output>
          <Button variant="ghost" aria-label={t('放大')} className="size-11 p-0!" disabled={larger === undefined}
            onClick={() => larger !== undefined && setZoom({ percent: larger })}>
            <Plus size={18} aria-hidden />
          </Button>
          <Button variant="ghost" aria-label={t('适应窗口')} className="size-11 p-0!" onClick={() => setZoom({ percent: FIT_ZOOM })}>
            <Scan size={18} aria-hidden />
          </Button>
        </div>
      )}
    </div>
  )
}
