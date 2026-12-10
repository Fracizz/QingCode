import { Minus, Monitor, Plus, Smartphone, Tablet } from 'lucide-react'
import { t } from '@qn/codex-client'
import { BROWSER_PREVIEW_ZOOM_LEVELS, type BrowserPreviewZoomAction } from '../../../../shared/browserPreview'
import { IconButton } from '../../components/ui'

export function PreviewViewControls({ zoom, viewportWidth, disabled, onZoom, onViewportChange }: {
  zoom: number
  viewportWidth: number | null
  disabled: boolean
  onZoom: (action: BrowserPreviewZoomAction) => void
  onViewportChange: (width: number | null) => void
}) {
  const viewports = [
    { width: null, icon: Monitor, label: t('自适应网页宽度') },
    { width: 768, icon: Tablet, label: t('平板预览（最大 768 CSS 像素）') },
    { width: 390, icon: Smartphone, label: t('手机预览（最大 390 CSS 像素）') },
  ]
  return <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 border-b border-qn-border bg-qn-sidebar px-2 py-0.5">
    <div role="group" aria-label={t('网页视口')} className="flex items-center gap-0.5">
      {viewports.map(({ width, icon: Icon, label }) => <IconButton key={width ?? 'responsive'} size="sm" label={label} tooltipSide="top"
        aria-pressed={viewportWidth === width} className="aria-pressed:bg-qn-active aria-pressed:text-qn-text"
        disabled={disabled} onClick={() => onViewportChange(width)}><Icon size={14} /></IconButton>)}
    </div>
    <div role="group" aria-label={t('网页缩放')} className="flex items-center gap-0.5">
      <IconButton size="sm" label={t('缩小网页')} tooltipSide="top" disabled={disabled || zoom <= BROWSER_PREVIEW_ZOOM_LEVELS[0]}
        onClick={() => onZoom('out')}><Minus size={14} /></IconButton>
      <IconButton size="sm" label={t('重置网页缩放（当前 {percent}%）', { percent: zoom })} tooltipSide="top"
        className="w-auto min-w-10 px-1 text-ui-xs tabular-nums" disabled={disabled} onClick={() => onZoom('reset')}>{zoom}%</IconButton>
      <IconButton size="sm" label={t('放大网页')} tooltipSide="top" disabled={disabled || zoom >= BROWSER_PREVIEW_ZOOM_LEVELS.at(-1)!}
        onClick={() => onZoom('in')}><Plus size={14} /></IconButton>
    </div>
  </div>
}
