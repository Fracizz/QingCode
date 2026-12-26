import { t, translateMessage } from '@qn/codex-client'
import { Download, Minus, Plus, RotateCw, Scan } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type TouchEvent } from 'react'
import { callDevice } from '../client'
import { attachmentBytes } from '../composerLogic'
import { basename, imageMime } from '../fileLinks'
import { getWindowNativePort, NativeRequestError } from '../native'
import { toast } from '../toast'
import { Button, Loading, LoadingIcon } from './ui'

const MIN_ZOOM = 25
const FIT_ZOOM = 100
const MAX_ZOOM = 400
const MAX_NATIVE_SAVE_BYTES = 10 * 1024 * 1024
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

function ImageDownload({ src, name }: { src: string; name: string }) {
  const [saving, setSaving] = useState(false)
  const header = /^data:image\/(png|jpeg|gif|webp);base64,/i.exec(src)
  if (!header) return null
  const format = header[1]!.toLowerCase()
  const mime = 'image/' + format
  const base = basename(name).replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, '_').trim()
  // 附件可能经过压缩转换，扩展名以实际预览格式为准。
  const stem = base.replace(/\.(?:png|jpe?g|gif|webp|heic|heif|avif)$/i, '') || 'image'
  const filename = imageMime(base) === mime ? base : stem + '.' + (format === 'jpeg' ? 'jpg' : format)
  const label = t('下载图片')
  if (!getWindowNativePort()) {
    return <a className="qn-button qn-button-ghost size-11 p-0!" aria-label={label} href={src} download={filename}>
      <Download size={18} aria-hidden />
    </a>
  }
  async function save() {
    // 超限图片在序列化之前拦下，避免向 WebView 桥传递整份大字符串。
    if (attachmentBytes([{ name: filename, mime, dataUrl: src }]) > MAX_NATIVE_SAVE_BYTES) {
      toast(t('图片超过大小限制。'), { tone: 'error' })
      return
    }
    setSaving(true)
    try {
      const base64 = src.slice(src.indexOf(',') + 1)
      if (await callDevice<boolean>('image.save', { name: filename, mime, base64 }, 0)) {
        toast(t('已保存图片'), { tone: 'ok' })
      }
    } catch (error) {
      toast(error instanceof NativeRequestError && error.code !== 'unsupported' ? translateMessage(error.message) : t('下载失败'), { tone: 'error' })
    } finally {
      setSaving(false)
    }
  }
  return <Button variant="ghost" className="size-11 p-0!" aria-label={label} disabled={saving} onClick={() => void save()}>
    {saving ? <LoadingIcon size={18} /> : <Download size={18} aria-hidden />}
  </Button>
}

export function ZoomableImage({ src, alt, error, downloadName, onBlankClick, onSwipe }: {
  src: string
  alt: string
  error: ReactNode
  downloadName?: string
  onBlankClick?: () => void
  onSwipe?: (direction: -1 | 1) => void
}) {
  const [size, setSize] = useState<{ width: number; height: number } | null>()
  const [rotation, setRotation] = useState(0)
  const sideways = rotation % 180 !== 0
  const width = sideways ? size?.height : size?.width
  const height = sideways ? size?.width : size?.height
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
    if (!stage || !size) return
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
  }, [size])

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
    if (!size || !pinch?.distance || !rect?.width || !rect.height) return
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
        {/* 外框按旋转后的宽高参与布局，避免原方向的边界撑大滚动区。 */}
        <div className="qn-image-frame" hidden={!size} style={width && height ? {
          width: `calc(min(${width}px, 100cqw, ${100 * width / height}cqh) * ${zoom.percent / 100})`,
          aspectRatio: `${width} / ${height}`,
        } : undefined}>
          <img ref={imageRef} src={src} alt={alt} draggable={false} decoding="async"
            style={{ height: sideways ? '100cqw' : '100%', transform: `translate(-50%, -50%) rotate(${rotation}deg)` }}
            onLoad={({ currentTarget }) => setSize({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })}
            onError={() => setSize(null)} />
        </div>
        {size === undefined && <div className="m-auto"><Loading text={t('正在加载图片…')} /></div>}
        {size === null && <div className="m-auto">{error}</div>}
      </div>
      {size && (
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
          <Button variant="ghost" aria-label={t('顺时针旋转 90°')} className="size-11 p-0!" onClick={() => {
            gesture.current = null
            setRotation((angle) => (angle + 90) % 360)
            setZoom({ percent: FIT_ZOOM })
          }}>
            <RotateCw size={18} aria-hidden />
          </Button>
          {downloadName !== undefined && <ImageDownload src={src} name={downloadName} />}
        </div>
      )}
    </div>
  )
}
