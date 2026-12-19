import { ImageIcon, X } from 'lucide-react'
import type { RefObject } from 'react'
import { ImagePreviewGroup, ImageThumbnail } from './ImageThumbnail'
import { t } from '@qn/codex-client'

export type ComposerImage = { key: string | number; name: string; preview?: string; removeLabel: string; remove: () => void }

/** 输入框与消息编辑器共用的附图条：方形缩略图加右上角移除角标。triggers 按图片名登记，供正文标签打开同一组预览。 */
export function ComposerImages({ images, disabled, triggers }: {
  images: readonly ComposerImage[]
  disabled: boolean
  triggers: RefObject<Map<string, HTMLButtonElement>>
}) {
  return (
    <ImagePreviewGroup>
      <ul className="qn-composer-images" aria-label={t('图片附件')}>
        {images.map(({ key, name, preview, removeLabel, remove }) => (
          <li className="qn-composer-image" key={key}>
            {preview ? <ImageThumbnail src={preview} alt={name} className="qn-composer-image-img" buttonRef={(button) => {
              if (button) triggers.current.set(name, button)
              else triggers.current.delete(name)
            }} /> : <span role="img" aria-label={name} title={name} className="qn-composer-image-img qn-composer-image-empty">
              <ImageIcon size={20} aria-hidden />
            </span>}
            <button type="button" className="qn-composer-image-remove" disabled={disabled} onClick={remove} aria-label={removeLabel}>
              <X size={12} strokeWidth={2.5} aria-hidden />
            </button>
          </li>
        ))}
      </ul>
    </ImagePreviewGroup>
  )
}
