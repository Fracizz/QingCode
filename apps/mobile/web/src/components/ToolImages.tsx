import { ImageOff } from 'lucide-react'
import { t, toolImages, type ItemView } from '@qn/codex-client'
import { useContext, useEffect, useRef, useState } from 'react'
import { useMobilePreferences } from '../mobilePreferences'
import { ImagePreviewGroup, ImageThumbnail } from './ImageThumbnail'
import { FileActionsContext, SandboxImageLoaderContext } from './MessageMarkdown'

const MAX_SHOWN = 8
const IMAGE_CLASS = 'qn-message-image h-24 min-w-16 max-w-40 rounded-lg object-cover'

/** 进入视口才请求缩略图，点开再取原图。读取失败时保留文件名，不影响查看步骤。 */
function TargetImage({ path, name, load }: {
  path: string; name: string; load: NonNullable<React.ContextType<typeof SandboxImageLoaderContext>>
}) {
  const placeholder = useRef<HTMLSpanElement>(null)
  const [result, setResult] = useState<{ src: string | null } | 'failed'>()
  useEffect(() => {
    let active = true
    const read = () => void load(path, true).then((src) => { if (active) setResult({ src }) }, () => { if (active) setResult('failed') })
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      if (active && entries.some((entry) => entry.isIntersecting)) {
        observer?.disconnect()
        read()
      }
    })
    if (observer && placeholder.current) observer.observe(placeholder.current)
    else read()
    return () => { active = false; observer?.disconnect() }
  }, [load, path])
  const original = () => load(path)
  if (result && result !== 'failed') {
    return result.src
      ? <ImageThumbnail src={result.src} original={original} alt={name} className={IMAGE_CLASS} onImageError={() => setResult('failed')} />
      : <ImageThumbnail src="" original={original} alt={name}>{name} · {t('点按查看原图')}</ImageThumbnail>
  }
  return (
    <span ref={placeholder} role={result ? 'img' : undefined} aria-label={result && t('{label}（图片加载失败）', { label: name })}
      className="flex h-24 w-32 flex-col items-center justify-center gap-1 rounded-lg bg-qn-card px-2 text-2xs text-qn-muted">
      {result && <ImageOff size={16} aria-hidden />}
      <span className="max-w-full truncate">{name}</span>
    </span>
  )
}

/** Agent 查看过的图片和工具返回的图片，排在步骤下方，点按可放大并左右翻看。设置里关闭后只留生成的图片。 */
export function ToolImages({ items }: { items: readonly ItemView[] }) {
  const load = useContext(SandboxImageLoaderContext)
  const cwd = useContext(FileActionsContext)?.cwd
  const showViewed = useMobilePreferences((state) => state.showViewedImages)
  const [expanded, setExpanded] = useState(false)
  const images = toolImages(items, cwd, showViewed).filter((image) => 'src' in image || load)
  if (!images.length) return null
  const rest = images.length - MAX_SHOWN
  return (
    <div className="flex flex-wrap items-center gap-2 px-2.5 py-1" data-tool-images>
      <ImagePreviewGroup>
        {images.slice(0, expanded ? undefined : MAX_SHOWN).map((image) => 'src' in image
          ? <ImageThumbnail key={image.key} src={image.src} alt={image.name} className={IMAGE_CLASS} loading="lazy" />
          : <TargetImage key={image.key} path={image.path} name={image.name} load={load!} />)}
      </ImagePreviewGroup>
      {rest > 0 && (
        <button type="button" className="min-h-11 px-2 text-xs text-qn-accent" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? t('收起') : rest === 1 ? t('另有 1 张图片') : t('另有 {count} 张图片', { count: rest })}
        </button>
      )}
    </div>
  )
}
