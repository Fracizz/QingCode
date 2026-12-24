import { useEffect, useState, type ComponentPropsWithoutRef } from 'react'
import { imageDataUrl, isImagePath, sandboxRelativePath, SANDBOX_IMAGE_ROOT, t } from '@qn/codex-client'
import { serverCall } from '../workspace/serverCall'
import { parseFileHref } from './fileLinks'

const NETWORK_PATH = /^[\\/]{2}([^\\/]+)/

/** 解析文档引用的目标机图片；网页、data 地址和非图片文件返回 null。 */
export function markdownImagePath(src: string, cwd: string): string | null {
  const path = parseFileHref(src, cwd)?.path
  if (!path || !isImagePath(path)) return null
  // 图片会自动读取：不让文档引向其他网络主机，避免 Windows 目标把登录凭据发给对方。
  const host = NETWORK_PATH.exec(path)?.[1]?.toLowerCase()
  return host && host !== NETWORK_PATH.exec(cwd)?.[1]?.toLowerCase() ? null : path
}

/** Markdown 文件里的图片：本地路径从文档所在目标机读取，读取或加载失败时显示替代文字。 */
export function MarkdownFileImage({ src = '', alt, title, targetId, cwd, revision, ...props }: ComponentPropsWithoutRef<'img'> & {
  src?: string
  targetId: string
  cwd: string
  /** 文档重新读取后递增，图片随之更新 */
  revision?: number
}) {
  const path = markdownImagePath(src, cwd)
  const [loaded, setLoaded] = useState<{ key: string; url: string | null }>()
  const [failedUrl, setFailedUrl] = useState<string>()
  const key = `${targetId}\n${path}`

  useEffect(() => {
    if (!path) return
    let active = true
    const relative = sandboxRelativePath(path)
    const request = relative
      ? serverCall(targetId, 'fs.project.preview', { root: SANDBOX_IMAGE_ROOT, path: relative, encoding: 'base64' })
      : serverCall(targetId, 'fs.read', { path, encoding: 'base64' })
    void request.then((file) => {
      if (active) setLoaded({ key, url: file.encoding === 'base64' && !file.truncated ? imageDataUrl(file.content, path) || null : null })
    }, () => { if (active) setLoaded({ key, url: null }) })
    return () => { active = false }
  }, [key, path, targetId, revision])

  const label = alt || t('图片')
  // 重新读取期间保留已显示的图片，避免刷新时闪动。
  const current = loaded?.key === key ? loaded : undefined
  const url = path ? current?.url : /^(?:https?|data):/i.test(src) ? src : null
  if (url === undefined) return <span className="text-qn-muted">{label}</span>
  if (!url || url === failedUrl) return <span className="text-qn-muted" data-qn-tip={title}>{t('{label}（图片加载失败）', { label })}</span>
  // Tailwind 默认把图片设为块级，README 里并排的徽章会各占一行。
  return <img {...props} className="inline-block align-middle" src={url} alt={alt} data-qn-tip={title}
    data-qn-image-path={path ?? undefined} onError={() => setFailedUrl(url)} />
}
