import { useEffect, useState } from 'react'
import { ImageOff } from 'lucide-react'
import { imageDataUrl, sandboxRelativePath, SANDBOX_IMAGE_ROOT, t, toolImages, type ItemView } from '@qn/codex-client'
import { useSetting } from '../features/settings/settingsStore'
import { serverCall } from '../features/workspace/serverCall'
import { ImagePreviewGroup } from './ImagePreview'
import { MessageImage } from './MessageImage'
import { useMessageFileContext } from './useMessageFileContext'

const MAX_SHOWN = 8
const CACHE_TTL = 60_000
const MAX_CACHED = 24
const cache = new Map<string, { expires: number; image: Promise<string | null> }>()

/** 收起的分组和展开后的步骤会先后显示同一张图，短时间内只读取一次。 */
function loadImage(targetId: string, path: string): Promise<string | null> {
  const key = `${targetId}\n${path}`
  const hit = cache.get(key)
  if (hit && hit.expires > Date.now()) return hit.image
  const relative = sandboxRelativePath(path)
  const image = (relative
    ? serverCall(targetId, 'fs.project.preview', { root: SANDBOX_IMAGE_ROOT, path: relative, encoding: 'base64' })
    : serverCall(targetId, 'fs.read', { path, encoding: 'base64' })
  ).then((file) => file.encoding === 'base64' && !file.truncated ? imageDataUrl(file.content, path) || null : null)
  cache.delete(key)
  cache.set(key, { expires: Date.now() + CACHE_TTL, image })
  // 断线等失败不缓存，再次显示时重新读取。
  image.catch(() => { if (cache.get(key)?.image === image) cache.delete(key) })
  while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!)
  return image
}

export function clearToolImageCache(): void {
  cache.clear()
}

function TargetImage({ targetId, path, name }: { targetId: string; path: string; name: string }) {
  const [src, setSrc] = useState<string | null>()
  useEffect(() => {
    let active = true
    loadImage(targetId, path).then((url) => { if (active) setSrc(url) }, () => { if (active) setSrc(null) })
    return () => { active = false }
  }, [targetId, path])
  if (src) return <MessageImage src={src} label={name} path={path} onImageError={() => setSrc(null)} />
  // 读取期间和读取失败时占用同样的位置，图片出现后下方内容不跳动。
  return (
    <span data-qn-tip={path} role={src === null ? 'img' : undefined} aria-label={src === null ? t('{label}（图片加载失败）', { label: name }) : undefined}
      className="flex w-[clamp(6.5rem,30cqw,9rem)] max-w-full flex-col rounded-xl bg-qn-card p-1 text-qn-muted shadow-[var(--qn-card-shadow)]">
      <span className="flex aspect-[16/10] items-center justify-center rounded-lg bg-qn-code">{src === null && <ImageOff size={16} aria-hidden />}</span>
      <span className="truncate px-1.5 py-1 text-ui-xs">{name}</span>
    </span>
  )
}

/** Agent 查看过的图片和工具返回的图片，排在步骤下方，点击可放大并依次翻看。设置里关闭后只留生成的图片。 */
export function ToolImages({ items }: { items: readonly ItemView[] }) {
  const context = useMessageFileContext()
  const showViewed = useSetting((settings) => settings.general.showViewedImages)
  const [expanded, setExpanded] = useState(false)
  const images = toolImages(items, context?.cwd, showViewed).filter((image) => 'src' in image || context)
  if (!images.length) return null
  const rest = images.length - MAX_SHOWN
  return (
    <div className="flex flex-wrap items-center gap-2 py-1 pl-6" data-tool-images>
      <ImagePreviewGroup>
        {images.slice(0, expanded ? undefined : MAX_SHOWN).map((image) => 'src' in image
          ? <MessageImage key={image.key} src={image.src} label={image.name} />
          : <TargetImage key={`${context!.targetId}:${image.key}`} targetId={context!.targetId} path={image.path} name={image.name} />)}
      </ImagePreviewGroup>
      {rest > 0 && (
        <button type="button" className="qn-button-subtle qn-button-quiet qn-button-sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? t('收起') : rest === 1 ? t('另有 1 张图片') : t('另有 {count} 张图片', { count: rest })}
        </button>
      )}
    </div>
  )
}
