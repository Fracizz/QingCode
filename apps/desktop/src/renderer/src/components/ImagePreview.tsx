import { t } from '@qn/codex-client'
import { createImagePreviewGroup, stepImagePreview, type ImagePreviewSelection } from '@qn/codex-client/browser/image-preview'
import { Check, ChevronLeft, ChevronRight, Copy, Image as ImageIcon, Maximize2, Minimize2, X } from 'lucide-react'
import { createContext, useContext, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { copyImage } from '../features/composer/imageClipboard'
import { ResizeHandle } from './ResizeHandle'
import { IconButton } from './ui'
import { ZoomableImage } from './ZoomableImage'

type PreviewImage = { src: string; alt: string; label: string }
type ImageButtonRef = (button: HTMLButtonElement | null) => void
type Size = { width: number; height: number }

const MIN_PANEL_WIDTH = 384
const MIN_PANEL_HEIGHT = 160

const PreviewGroup = createContext<ReturnType<typeof createImagePreviewGroup<PreviewImage>> | null>(null)

export function ImagePreviewGroup({ children, copyable }: { children: ReactNode; copyable?: boolean }) {
  const [preview, setPreview] = useState<ImagePreviewSelection<PreviewImage> | null>(null)
  const [group] = useState(() => createImagePreviewGroup(setPreview))
  return (
    <PreviewGroup.Provider value={group}>
      {children}
      {preview && <ImagePreviewDialog {...preview} copyable={copyable} onClose={() => setPreview(null)}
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

function ImagePreviewDialog({ images, index, copyable, onClose, onStep }: {
  images: PreviewImage[]
  index: number
  copyable?: boolean
  onClose: () => void
  onStep: (direction: -1 | 1) => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const navigation = useRef<HTMLDivElement>(null)
  const previousButton = useRef<HTMLButtonElement>(null)
  const nextButton = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef<RefObject<HTMLElement | null> | null>(null)
  const image = images[index]!
  const multiple = images.length > 1
  const [expanded, setExpanded] = useState(false)
  const [panelSize, setPanelSize] = useState<Partial<Size>>({})
  const [panelBounds, setPanelBounds] = useState<{ current: Size; available: Size }>()
  const resizeLabel = expanded ? t('还原图片预览窗口') : t('最大化图片预览窗口')
  const [measurements, setMeasurements] = useState<Partial<Record<number, Size>>>({})
  const size = measurements[index]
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

  return (
    <dialog ref={dialogRef} aria-label={image.label}
      className="qn-no-drag fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none items-center justify-center bg-transparent p-4 pt-12 outline-none backdrop:bg-qn-image-scrim backdrop:backdrop-blur-sm open:flex sm:px-8"
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || !multiple || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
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
          {size && <span className="hidden shrink-0 text-ui-xs text-qn-muted tabular-nums sm:inline">{size.width} × {size.height}</span>}
          {copyable && <CopyPreviewButton key={index} imageRef={imageRef} />}
          <IconButton label={resizeLabel} tooltip={false} data-qn-tip={resizeLabel} onClick={() => setExpanded((value) => !value)}>
            {expanded ? <Minimize2 size={16} aria-hidden /> : <Maximize2 size={16} aria-hidden />}
          </IconButton>
          <IconButton label={t('关闭图片预览')} tooltip={false} data-qn-tip={t('关闭图片预览')} onClick={onClose}>
            <X size={16} aria-hidden />
          </IconButton>
        </header>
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
        {!expanded && panelBounds && (
          <>
            <ResizeHandle centered orientation="vertical" value={panelBounds.current.width}
              min={Math.min(MIN_PANEL_WIDTH, panelBounds.available.width)} max={panelBounds.available.width}
              label={t('调整图片预览窗口宽度')} className="absolute inset-y-2 -right-1"
              onChange={(width) => setPanelSize((current) => ({ ...current, width }))}
              onReset={() => setPanelSize((current) => ({ ...current, width: undefined }))} />
            <ResizeHandle centered orientation="horizontal" value={panelBounds.current.height}
              min={Math.min(MIN_PANEL_HEIGHT, panelBounds.available.height)} max={panelBounds.available.height}
              label={t('调整图片预览窗口高度')} className="absolute inset-x-2 -bottom-1"
              onChange={(height) => setPanelSize((current) => ({ ...current, height }))}
              onReset={() => setPanelSize((current) => ({ ...current, height: undefined }))} />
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
      <button type="button" aria-label={t('复制图片')} disabled={state === 'copying'} onClick={() => void copy()}
        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-qn-hover px-2.5 text-ui text-qn-text outline-none hover:bg-qn-active focus-visible:ring-1 focus-visible:ring-qn-outline-hover">
        {state === 'copied' ? <Check size={14} /> : <Copy size={14} />}
        {label}
      </button>
      <span className="sr-only" role="status">{state === 'idle' ? '' : label}</span>
    </>
  )
}
