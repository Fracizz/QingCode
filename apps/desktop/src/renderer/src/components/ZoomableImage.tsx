import { useState, type MouseEvent, type ReactNode, type Ref } from 'react'
import { Minus, Plus } from 'lucide-react'
import { t } from '@qn/codex-client'
import { cn } from '../lib/cn'
import { IconButton } from './ui'

const ZOOM_LEVELS = [25, 50, 75, 100, 125, 150, 200, 300, 400]
const FIT_INDEX = ZOOM_LEVELS.indexOf(100)

export function ZoomableImage({ src, alt, className, imageRef, allowOriginalSize, onBlankClick, actions }: {
  src: string
  alt: string
  className?: string
  imageRef?: Ref<HTMLImageElement>
  allowOriginalSize?: boolean
  onBlankClick?: () => void
  actions?: ReactNode
}) {
  const [step, setStep] = useState(FIT_INDEX)
  const [originalSize, setOriginalSize] = useState(false)

  function reset(original: boolean) {
    setOriginalSize(original)
    setStep(FIT_INDEX)
  }

  const blankClick = (event: MouseEvent<HTMLElement>) => {
    if (event.target === event.currentTarget) onBlankClick?.()
  }

  return (
    <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', className)}>
      <div className="qn-scroll flex min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain [--qn-image-gutter:1rem] [container-type:size] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-qn-outline-hover"
        tabIndex={0} aria-label={t('图片查看区域')} role="region" onClick={blankClick}>
        <div className="m-auto shrink-0 p-(--qn-image-gutter)" onClick={blankClick}>
          {/* CSS zoom 参与布局，放大后可以滚到图片的四条边。适应窗口时给描边留出空间。 */}
          <img ref={imageRef} src={src} alt={alt} loading="lazy" draggable={false}
            className={cn(
              'block h-auto w-auto shadow-[var(--qn-card-shadow)] outline outline-qn-outline',
              originalSize ? 'max-h-none max-w-none'
                : 'max-h-[calc(100cqh-2*var(--qn-image-gutter))] max-w-[calc(100cqw-2*var(--qn-image-gutter))]',
              allowOriginalSize && (originalSize ? 'cursor-zoom-out' : 'cursor-zoom-in'),
            )}
            style={{ zoom: ZOOM_LEVELS[step]! / 100 }}
            onClick={allowOriginalSize ? () => reset(!originalSize) : undefined} />
        </div>
      </div>
      {/* 只有图片区域参与滚动，缩放与翻页始终可用。 */}
      <div className="flex shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-1 border-t border-qn-border bg-qn-panel px-2 py-2">
        <div role="group" aria-label={t('图片缩放')} className="flex flex-wrap items-center justify-center gap-1 rounded-lg bg-qn-hover p-1">
          <IconButton label={t('缩小')} tooltip={false} data-qn-tip={t('缩小')} disabled={step === 0}
            className="text-qn-text hover:bg-qn-active" onClick={() => setStep((value) => Math.max(0, value - 1))}>
            <Minus size={16} aria-hidden />
          </IconButton>
          <output className="min-w-10 text-center text-ui-sm font-medium text-qn-muted tabular-nums">{ZOOM_LEVELS[step]}%</output>
          <IconButton label={t('放大')} tooltip={false} data-qn-tip={t('放大')} disabled={step === ZOOM_LEVELS.length - 1}
            className="text-qn-text hover:bg-qn-active" onClick={() => setStep((value) => Math.min(ZOOM_LEVELS.length - 1, value + 1))}>
            <Plus size={16} aria-hidden />
          </IconButton>
          <button type="button" className="qn-button-subtle h-8 whitespace-nowrap outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover aria-pressed:bg-qn-nav-selected aria-pressed:font-semibold"
            aria-pressed={!originalSize && step === FIT_INDEX} onClick={() => reset(false)}>
            {t('适应窗口')}
          </button>
          {allowOriginalSize && (
            <button type="button" className="qn-button-subtle h-8 whitespace-nowrap outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover aria-pressed:bg-qn-nav-selected aria-pressed:font-semibold"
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
