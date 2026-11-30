import { useEffect, useRef, useState, type MouseEvent, type ReactNode, type Ref, type SyntheticEvent } from 'react'
import { Minus, Plus } from 'lucide-react'
import { t } from '@qn/codex-client'
import { cn } from '../lib/cn'
import { IconButton } from './ui'

const ZOOM_LEVELS = [25, 50, 75, 100, 125, 150, 200, 300, 400]
const FIT_INDEX = ZOOM_LEVELS.indexOf(100)
const ZOOM_MODE_CLASS = 'qn-press h-6 whitespace-nowrap rounded-md px-2 text-ui-xs text-qn-muted outline-none hover:bg-qn-hover hover:text-qn-text focus-visible:ring-1 focus-visible:ring-qn-outline-hover aria-pressed:bg-qn-segment-thumb aria-pressed:font-semibold aria-pressed:text-qn-segment-text'

function nextZoomStep(step: number, direction: -1 | 1): number {
  return Math.max(0, Math.min(ZOOM_LEVELS.length - 1, step + direction))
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
  const [step, setStep] = useState(FIT_INDEX)
  const [originalSize, setOriginalSize] = useState(false)
  const viewportRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const viewport = viewportRef.current!
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || event.deltaY === 0) return
      event.preventDefault()
      setStep((value) => nextZoomStep(value, event.deltaY < 0 ? 1 : -1))
    }
    // 用非被动监听拦截 Ctrl 滚轮的默认页面缩放，普通滚轮继续滚动画布。
    viewport.addEventListener('wheel', onWheel, { passive: false })
    return () => viewport.removeEventListener('wheel', onWheel)
  }, [])

  function reset(original: boolean) {
    setOriginalSize(original)
    setStep(FIT_INDEX)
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
          <img ref={imageRef} src={src} alt={alt} loading="lazy" draggable={false} onLoad={onImageLoad}
            className={cn(
              'block h-auto w-auto rounded-sm shadow-[var(--qn-card-shadow)] outline outline-qn-border-strong',
              originalSize ? 'max-h-none max-w-none'
                : 'max-h-[calc(100cqh-2*var(--qn-image-gutter))] max-w-[calc(100cqw-2*var(--qn-image-gutter))]',
              allowOriginalSize && (originalSize ? 'cursor-zoom-out' : 'cursor-zoom-in'),
            )}
            style={{ zoom: ZOOM_LEVELS[step]! / 100 }}
            onClick={allowOriginalSize ? () => reset(!originalSize) : undefined} />
        </div>
      </div>
      {/* 只有图片区域参与滚动，缩放与翻页始终可用。 */}
      <div className="flex shrink-0 flex-wrap items-center justify-center gap-x-4 gap-y-1 border-t border-qn-border bg-qn-panel px-2 py-1.5">
        <div role="group" aria-label={t('图片缩放')} className="flex flex-wrap items-center justify-center gap-0.5 rounded-lg bg-qn-segment-track p-0.5">
          <IconButton label={t('缩小')} tooltip={false} data-qn-tip={t('缩小（Ctrl + 滚轮向下）')} disabled={step === 0}
            size="sm" className="hover:bg-qn-segment-thumb" onClick={() => setStep((value) => nextZoomStep(value, -1))}>
            <Minus size={14} aria-hidden />
          </IconButton>
          <output className="min-w-9 text-center text-ui-xs font-medium text-qn-muted tabular-nums">{ZOOM_LEVELS[step]}%</output>
          <IconButton label={t('放大')} tooltip={false} data-qn-tip={t('放大（Ctrl + 滚轮向上）')} disabled={step === ZOOM_LEVELS.length - 1}
            size="sm" className="hover:bg-qn-segment-thumb" onClick={() => setStep((value) => nextZoomStep(value, 1))}>
            <Plus size={14} aria-hidden />
          </IconButton>
          <button type="button" className={ZOOM_MODE_CLASS}
            aria-pressed={!originalSize && step === FIT_INDEX} onClick={() => reset(false)}>
            {t('适应窗口')}
          </button>
          {allowOriginalSize && (
            <button type="button" className={ZOOM_MODE_CLASS}
              aria-pressed={originalSize && step === FIT_INDEX} onClick={() => reset(true)}>
              {t('原始尺寸')}
            </button>
          )}
        </div>
        {actions}
      </div>
    </div>
  )
}
