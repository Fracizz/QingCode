import { useState } from 'react'
import { Minus, Monitor, Plus, Smartphone, Tablet } from 'lucide-react'
import { t } from '@qn/codex-client'
import {
  BROWSER_PREVIEW_ZOOM_LEVELS, isPreviewDimension, MAX_PREVIEW_PIXELS, MIN_PREVIEW_PIXELS, type BrowserPreviewZoomAction,
} from '../../../../shared/browserPreview'
import { Tip } from '../../components/primitives'
import { IconButton } from '../../components/ui'
import { Segmented } from '../settings/fields'
import { maxPhoneWidth, phonePreset, type PhoneRatio, type PhoneViewport, type PreviewDevice } from './previewModel'

export function PreviewViewControls({ zoom, device, phone, disabled, onZoom, onDeviceChange, onPhoneChange }: {
  zoom: number
  device: PreviewDevice
  phone: PhoneViewport
  disabled: boolean
  onZoom: (action: BrowserPreviewZoomAction) => void
  onDeviceChange: (device: PreviewDevice) => void
  onPhoneChange: (phone: PhoneViewport) => void
}) {
  const viewports = [
    { id: 'responsive', icon: Monitor, label: t('自适应网页宽度') },
    { id: 'tablet', icon: Tablet, label: t('平板预览（最大 768 CSS 像素）') },
    { id: 'phone', icon: Smartphone, label: t('手机预览') },
  ] as const
  return <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-qn-border bg-qn-sidebar px-2 py-0.5">
    <div role="group" aria-label={t('网页视口')} className="flex items-center gap-0.5">
      {viewports.map(({ id, icon: Icon, label }) => <IconButton key={id} size="sm" label={label} tooltipSide="top"
        aria-pressed={device === id} className="aria-pressed:bg-qn-active aria-pressed:text-qn-text"
        disabled={disabled} onClick={() => onDeviceChange(id)}><Icon size={14} /></IconButton>)}
    </div>
    {device === 'phone' && <div className="order-last flex flex-wrap items-center justify-center gap-x-2 gap-y-1 @min-[540px]:order-none @max-[540px]:w-full">
      <Segmented<PhoneRatio> ariaLabel={t('手机屏幕比例（高比宽）')} value={phone.ratio}
        className="gap-0.5 tabular-nums [&>button]:min-h-6 [&>button]:px-1.5 [&>button]:py-0 [&>button]:text-ui-xs"
        options={[
          { value: '19.5:9', label: '19.5:9', disabled },
          { value: '16:9', label: '16:9', disabled },
          { value: 'custom', label: t('自定义'), disabled },
        ]}
        onChange={(ratio) => onPhoneChange(ratio === 'custom' ? { ...phone, ratio } : phonePreset(ratio, phone.width))} />
      <div className="flex items-center gap-1 text-ui-xs text-qn-muted">
        <PixelInput label={t('手机预览宽度（CSS 像素）')} value={phone.width} max={maxPhoneWidth(phone.ratio)} disabled={disabled}
          onChange={(width) => onPhoneChange(phone.ratio === 'custom' ? { ...phone, width } : phonePreset(phone.ratio, width))} />
        <span aria-hidden>×</span>
        <PixelInput label={t('手机预览高度（CSS 像素）')} value={phone.height} disabled={disabled}
          onChange={(height) => onPhoneChange({ ...phone, height, ratio: 'custom' })} />
        <span>px</span>
      </div>
    </div>}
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

function PixelInput({ label, value, max = MAX_PREVIEW_PIXELS, disabled, onChange }: {
  label: string
  value: number
  max?: number
  disabled: boolean
  onChange: (value: number) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const pixels = Number(draft ?? value)
  const valid = isPreviewDimension(pixels) && pixels <= max && (draft === null || /^\d+$/.test(draft))
  return <Tip label={t('{label}，范围 {min}–{max}', { label, min: MIN_PREVIEW_PIXELS, max })}>
    <input aria-label={label} inputMode="numeric" disabled={disabled} value={draft ?? value}
      className="qn-input h-6 w-12 px-1 py-0 text-center text-ui-xs tabular-nums aria-invalid:border-qn-danger"
      aria-invalid={!valid}
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
        event.preventDefault()
        event.stopPropagation()
        if (event.key === 'Escape') setDraft(null)
        else event.currentTarget.blur()
      }}
      onBlur={() => {
        if (valid && pixels !== value) onChange(pixels)
        setDraft(null)
      }} />
  </Tip>
}
