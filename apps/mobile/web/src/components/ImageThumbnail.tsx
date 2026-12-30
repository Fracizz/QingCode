import { t } from '@qn/codex-client'
import { createImagePreviewGroup, stepImagePreview, type ImagePreviewSelection } from '@qn/codex-client/browser/image-preview'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Dialog } from './ui'
import { MessageLink } from './MessageLink'
import { ZoomableImage } from './ZoomableImage'

type PreviewImage = {
  src: string
  original?: () => Promise<string | null>
  alt: string
  downloadName?: string
  externalHref?: string
}

const PreviewGroup = createContext<ReturnType<typeof createImagePreviewGroup<PreviewImage>> | null>(null)

function OriginalImage({ image, close, swipe }: {
  image: PreviewImage; close: () => void; swipe?: (direction: -1 | 1) => void
}) {
  const [src, setSrc] = useState<string | null | undefined>(image.original ? undefined : image.src)
  useEffect(() => {
    if (!image.original) return
    let active = true
    void image.original().then((url) => { if (active) setSrc(url) }, () => { if (active) setSrc(null) })
    return () => { active = false }
  }, [image])
  const error = (
    <div className="text-center text-sm text-qn-muted" role="status">
      <p>{t('无法加载图片')}</p>
      {image.externalHref && <a className="qn-button qn-button-ghost mt-2 text-qn-accent underline" href={image.externalHref} target="_blank" rel="noreferrer">{t('在浏览器中打开图片')}</a>}
    </div>
  )
  if (src === undefined) return <p role="status" className="text-center text-sm text-qn-muted">{t('正在加载图片…')}</p>
  return src ? <ZoomableImage src={src} alt={image.alt} onBlankClick={close}
    downloadName={image.downloadName ?? image.alt} onSwipe={swipe} error={error} /> : error
}

export function ImagePreviewGroup({ children }: { children: ReactNode }) {
  const [preview, setPreview] = useState<ImagePreviewSelection<PreviewImage> | null>(null)
  const [group] = useState(() => createImagePreviewGroup(setPreview))
  const close = () => setPreview(null)
  const step = (direction: -1 | 1) => setPreview((current) => stepImagePreview(current, direction))
  const image = preview?.images[preview.index]
  const navigation = preview && preview.images.length > 1
  return (
    <PreviewGroup.Provider value={group}>
      {children}
      {preview && image && (
        <Dialog title={image.alt} placement="full" onClose={close} headerActions={navigation && (
          <div className="qn-zoom-bar" role="group" aria-label={t('切换图片')}>
            <Button variant="ghost" className="size-11 p-0!" aria-label={t('上一张图片')}
              disabled={preview.index === 0} onClick={() => step(-1)}><ChevronLeft size={20} aria-hidden /></Button>
            <output aria-label={t('图片位置')} className="min-w-10 text-center text-sm text-qn-muted tabular-nums">
              {preview.index + 1} / {preview.images.length}
            </output>
            <Button variant="ghost" className="size-11 p-0!" aria-label={t('下一张图片')}
              disabled={preview.index === preview.images.length - 1} onClick={() => step(1)}><ChevronRight size={20} aria-hidden /></Button>
          </div>
        )}>
          <OriginalImage key={preview.index} image={image} close={close} swipe={navigation ? step : undefined} />
        </Dialog>
      )}
    </PreviewGroup.Provider>
  )
}

export function ImageThumbnail({ src, original, alt, width, className, loading, externalHref, buttonRef, onImageError, children, sandbox, downloadName }: PreviewImage & {
  className?: string
  width?: number
  loading?: 'lazy'
  buttonRef?: (button: HTMLButtonElement | null) => void
  onImageError?: () => void
  children?: ReactNode
  sandbox?: { path: string; download: () => void }
}) {
  const button = useRef<HTMLButtonElement | null>(null)
  const group = useContext(PreviewGroup)
  if (!group) throw new Error('ImageThumbnail requires an ImagePreviewGroup')
  const ref = group.register({ src, original, alt, externalHref, downloadName: sandbox?.path ?? downloadName }, (node) => {
    button.current = node
    buttonRef?.(node)
  })
  const style = children == null ? 'qn-image-thumbnail' : 'qn-path-link qn-message-link'
  const label = children == null ? t('查看图片：{alt}', { alt }) : undefined
  const content = children ?? <img src={src} alt={alt} width={width} className={className} loading={loading} decoding="async" onError={onImageError} />
  const open = () => { if (button.current) group.open(button.current) }
  if (sandbox) return <MessageLink link={{ kind: 'file', ...sandbox, open }}
    imageButton={{ ref, className: style, label }}>{content}</MessageLink>
  return <button type="button" className={style} aria-label={label} aria-haspopup="dialog" ref={ref} onClick={open}>
    {content}
  </button>
}
