import { t } from '@qn/codex-client'
import { createImagePreviewGroup, stepImagePreview, type ImagePreviewSelection } from '@qn/codex-client/browser/image-preview'
import { Check, ChevronLeft, ChevronRight, Copy, Image as ImageIcon, Maximize2, Minimize2, X } from 'lucide-react'
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { copyImage } from '../features/composer/imageClipboard'
import { useWindowScrim } from '../lib/theme'
import { ImageMenu } from './ImageMenu'
import { ResizeHandle } from './ResizeHandle'
import { IconButton } from './ui'
import { ZoomableImage } from './ZoomableImage'

type PreviewImage = { src: string; alt: string; label: string; onSave?: () => void; path?: string }
type ImageButtonRef = (button: HTMLButtonElement | null) => void
type Size = { width: number; height: number }
type CornerDrag = { pointerId: number; x: number; y: number; size: Size }

const MIN_PANEL_WIDTH = 384
const MIN_PANEL_HEIGHT = 160
const RESIZE_EDGES = [
  { axis: 'width', direction: 1, className: 'inset-y-3 -right-1' },
  { axis: 'height', direction: 1, className: 'inset-x-3 -bottom-1' },
  { axis: 'width', direction: -1, className: 'inset-y-3 -left-1' },
  { axis: 'height', direction: -1, className: 'inset-x-3 -top-1' },
] as const
const RESIZE_CORNERS = [
  { className: '-left-1 -top-1 cursor-nwse-resize', horizontal: -1, vertical: -1 },
  { className: '-right-1 -top-1 cursor-nesw-resize', horizontal: 1, vertical: -1 },
  { className: '-left-1 -bottom-1 cursor-nesw-resize', horizontal: -1, vertical: 1 },
  { className: '-right-1 -bottom-1 cursor-nwse-resize', horizontal: 1, vertical: 1 },
] as const

const PreviewGroup = createContext<ReturnType<typeof createImagePreviewGroup<PreviewImage>> | null>(null)

export function ImagePreviewGroup({ children }: { children: ReactNode }) {
  const [preview, setPreview] = useState<ImagePreviewSelection<PreviewImage> | null>(null)
  const [group] = useState(() => createImagePreviewGroup(setPreview))
  return (
    <PreviewGroup.Provider value={group}>
      {children}
      {preview && <ImagePreviewDialog {...preview} onClose={() => setPreview(null)}
        onStep={(direction) => setPreview((current) => stepImagePreview(current, direction))} />}
    </PreviewGroup.Provider>
  )
}

export function useImagePreview(image: PreviewImage, buttonRef?: ImageButtonRef) {
  const group = useContext(PreviewGroup)
  if (!group) throw new Error('Image previews require an ImagePreviewGroup')
  return {
    ref: group.register(image, buttonRef),
    open: group.open,
  }
}

function ImagePreviewDialog({ images, index, onClose, onStep }: {
  images: PreviewImage[]
  index: number
  onClose: () => void
  onStep: (direction: -1 | 1) => void
}) {
  // 与 styles.css 的 --color-qn-image-scrim 不透明度一致。
  useWindowScrim(true, 0.6)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const navigation = useRef<HTMLDivElement>(null)
  const previousButton = useRef<HTMLButtonElement>(null)
  const nextButton = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef<RefObject<HTMLElement | null> | null>(null)
  const backdropPress = useRef(false)
  const image = images[index]!
  const multiple = images.length > 1
  const [expanded, setExpanded] = useState(false)
  const [panelSize, setPanelSize] = useState<Partial<Size>>({})
  const [panelBounds, setPanelBounds] = useState<{ current: Size; available: Size }>()
  const cornerDrag = useRef<CornerDrag | null>(null)
  const resizeLabel = expanded ? t('还原图片预览窗口') : t('最大化图片预览窗口')
  const [measurements, setMeasurements] = useState<Partial<Record<number, Size>>>({})
  const size = measurements[index]
  const [menuContainer, setMenuContainer] = useState<HTMLDialogElement | null>(null)
  // 应用通知被模态弹窗遮住，右键操作的结果显示在标题栏。
  const [notice, setNotice] = useState<{ index: number; text: string }>()
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(undefined), 2500)
    return () => window.clearTimeout(timer)
  }, [notice])
  const panelStyle = {
    '--qn-preview-image-width': size && `${size.width}px`,
    '--qn-preview-image-height': size && `${size.height}px`,
    '--qn-preview-image-ratio': size && size.width / size.height,
    '--qn-preview-panel-width': panelSize.width == null ? undefined : `${panelSize.width}px`,
    '--qn-preview-panel-height': panelSize.height == null ? undefined : `${panelSize.height}px`,
  } as CSSProperties
  useLayoutEffect(() => {
    const dialog = dialogRef.current!
    dialog.showModal()
    setMenuContainer(dialog)
    // 预览打开时先聚焦弹窗本身，按 Tab 再进入工具按钮。
    dialog.focus({ preventScroll: true })
    return () => { if (dialog.open) dialog.close() }
  }, [])
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const dialog = dialogRef.current!
    const panel = panelRef.current!
    let available: Size | undefined
    const observer = new ResizeObserver((entries) => {
      // 弹窗内容区已扣除内边距。拖动从当前可见尺寸开始，应用窗口变窄后也不会跳动。
      available = entries.find((entry) => entry.target === dialog)?.contentRect ?? available
      if (!available) return
      const { width, height } = panel.getBoundingClientRect()
      setPanelBounds({ current: { width, height }, available })
    })
    observer.observe(dialog)
    observer.observe(panel, { box: 'border-box' })
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    restoreFocus.current?.current?.focus({ preventScroll: true })
    restoreFocus.current = null
  }, [index])

  const step = (direction: -1 | 1) => {
    if (index + direction < 0 || index + direction >= images.length) return
    // 翻页重置缩放和滚动，保留翻页控件的焦点以便连续操作。
    const active = document.activeElement
    restoreFocus.current = active === previousButton.current ? previousButton
      : active === nextButton.current ? nextButton : navigation
    onStep(direction)
  }

  const beginCornerDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || cornerDrag.current) return
    const { width, height } = panelRef.current!.getBoundingClientRect()
    if (!width || !height) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    cornerDrag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, size: { width, height } }
  }

  const moveCornerDrag = (event: PointerEvent<HTMLDivElement>, corner: (typeof RESIZE_CORNERS)[number]) => {
    const drag = cornerDrag.current
    if (drag?.pointerId !== event.pointerId || !panelBounds) return
    const { width, height } = drag.size
    const dx = (event.clientX - drag.x) * corner.horizontal
    const dy = (event.clientY - drag.y) * corner.vertical
    const { available } = panelBounds
    // 把指针位移投影到初始对角线。面板居中，两端同时移动，因此尺寸增量是投影的两倍。
    const scale = 1 + 2 * (dx * width + dy * height) / (width ** 2 + height ** 2)
    const max = Math.min(available.width / width, available.height / height)
    const min = Math.min(1, max, Math.max(MIN_PANEL_WIDTH / width, MIN_PANEL_HEIGHT / height))
    const fit = Math.min(max, Math.max(min, scale))
    setPanelSize({ width: width * fit, height: height * fit })
  }

  const endCornerDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (cornerDrag.current?.pointerId === event.pointerId) cornerDrag.current = null
  }

  return (
    <dialog ref={dialogRef} aria-label={image.label}
      className="qn-no-drag fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none items-center justify-center bg-transparent p-4 pt-12 outline-none backdrop:bg-qn-image-scrim backdrop:backdrop-blur-sm open:flex sm:px-8"
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onPointerDownCapture={(event) => { backdropPress.current = event.target === event.currentTarget }}
      onClick={(event) => {
        // 拖动后在面板外松手时，浏览器可能把 click 派发给遮罩。
        if (backdropPress.current && event.target === event.currentTarget) onClose()
      }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || !multiple || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
        // 右键菜单打开时，方向键不翻页。
        if (event.target instanceof Element && event.target.closest('[role="menu"]')) return
        event.preventDefault()
        event.stopPropagation()
        step(event.key === 'ArrowLeft' ? -1 : 1)
      }}>
      <div ref={panelRef} className="qn-image-preview-panel relative flex max-h-full max-w-full flex-col rounded-xl bg-qn-panel shadow-[var(--qn-shadow-dialog)] forced-colors:border"
        data-expanded={expanded ? '' : undefined} style={panelStyle}>
        <header className="flex shrink-0 items-center gap-2.5 border-b border-qn-border px-3 py-1.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-md bg-qn-segment-track text-qn-muted">
            <ImageIcon size={14} aria-hidden />
          </span>
          <h2 className="min-w-0 flex-1 truncate text-ui font-semibold text-qn-text" data-qn-tip={image.alt}>{image.alt}</h2>
          <span role="status" className="shrink-0 text-ui-xs text-qn-muted">{notice?.index === index ? notice.text : ''}</span>
          {size && <span className="hidden shrink-0 text-ui-xs text-qn-muted tabular-nums sm:inline">{size.width} × {size.height}</span>}
          <CopyPreviewButton key={index} imageRef={imageRef} />
          <IconButton label={resizeLabel} tooltip={false} data-qn-tip={resizeLabel} onClick={() => {
            cornerDrag.current = null
            setExpanded((value) => !value)
          }}>
            {expanded ? <Minimize2 size={16} aria-hidden /> : <Maximize2 size={16} aria-hidden />}
          </IconButton>
          <IconButton label={t('关闭图片预览')} tooltip={false} data-qn-tip={t('关闭图片预览')} onClick={onClose}>
            <X size={16} aria-hidden />
          </IconButton>
        </header>
        <ImageMenu src={image.src} label={image.alt} onSave={image.onSave} path={image.path} container={menuContainer}
          notify={(text) => setNotice({ index, text })}>
          <div className="contents">
            <ZoomableImage key={index} src={image.src} alt={image.alt} imageRef={imageRef} onBlankClick={onClose}
              className="flex-auto overflow-hidden rounded-b-xl bg-qn-code" viewportClassName="flex-[1_1_var(--qn-preview-viewport-basis)]"
              onImageLoad={({ currentTarget: { naturalWidth: width, naturalHeight: height } }) => {
                if (!size && width && height) setMeasurements((current) => ({ ...current, [index]: { width, height } }))
              }} actions={multiple && (
                <div ref={navigation} tabIndex={-1} role="group" aria-label={t('切换图片')}
                  className="flex shrink-0 items-center gap-0.5">
                  <IconButton ref={previousButton} label={t('上一张图片')} tooltip={false} size="sm"
                    aria-disabled={index === 0} className="aria-disabled:opacity-40" onClick={() => step(-1)}>
                    <ChevronLeft size={16} aria-hidden />
                  </IconButton>
                  <output aria-label={t('图片位置')} className="min-w-9 px-1 text-center text-ui-xs font-medium text-qn-muted tabular-nums">
                    {index + 1} / {images.length}
                  </output>
                  <IconButton ref={nextButton} label={t('下一张图片')} tooltip={false} size="sm"
                    aria-disabled={index === images.length - 1} className="aria-disabled:opacity-40" onClick={() => step(1)}>
                    <ChevronRight size={16} aria-hidden />
                  </IconButton>
                </div>
              )} />
          </div>
        </ImageMenu>
        {!expanded && panelBounds && (
          <>
            {RESIZE_EDGES.map(({ axis, direction, className }) => {
              const horizontalDrag = axis === 'width'
              const max = panelBounds.available[axis]
              return (
                <ResizeHandle key={className} centered showGrip={false} direction={direction}
                  orientation={horizontalDrag ? 'vertical' : 'horizontal'}
                  value={panelBounds.current[axis]} min={Math.min(horizontalDrag ? MIN_PANEL_WIDTH : MIN_PANEL_HEIGHT, max)} max={max}
                  label={direction === 1 ? (horizontalDrag ? t('调整图片预览窗口宽度') : t('调整图片预览窗口高度')) : undefined}
                  className={`absolute ${className}`}
                  onChange={(value) => setPanelSize((current) => ({
                    width: current.width ?? panelBounds.current.width,
                    height: current.height ?? panelBounds.current.height,
                    [axis]: value,
                  }))}
                  onReset={() => setPanelSize((current) => ({ ...current, [axis]: undefined }))} />
              )
            })}
            {RESIZE_CORNERS.map((corner) => (
              <div key={corner.className} aria-hidden data-preview-corner
                className={`absolute z-20 size-4 touch-none ${corner.className}`}
                onPointerDown={beginCornerDrag} onPointerMove={(event) => moveCornerDrag(event, corner)}
                onPointerUp={endCornerDrag} onPointerCancel={endCornerDrag} onLostPointerCapture={endCornerDrag}
                onDoubleClick={() => setPanelSize({})} />
            ))}
          </>
        )}
      </div>
    </dialog>
  )
}

function CopyPreviewButton({ imageRef }: { imageRef: RefObject<HTMLImageElement | null> }) {
  const [state, setState] = useState<'idle' | 'copying' | 'copied' | 'error'>('idle')
  const label = {
    idle: t('复制图片'),
    copying: t('复制中…'),
    copied: t('已复制图片'),
    error: t('复制失败，重试'),
  }[state]
  const copy = async () => {
    if (!imageRef.current || state === 'copying') return
    setState('copying')
    setState(await copyImage(imageRef.current) ? 'copied' : 'error')
  }
  return (
    <>
      {/* 与最大化、关闭按钮并列的图标按钮，复制结果通过提示文案与读屏状态反馈。 */}
      <IconButton label={t('复制图片')} tooltip={false} data-qn-tip={label} aria-busy={state === 'copying'}
        className={state === 'error' ? 'text-qn-danger' : undefined} onClick={() => void copy()}>
        {state === 'copied' ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
      </IconButton>
      <span className="sr-only" role="status">{state === 'idle' ? '' : label}</span>
    </>
  )
}
