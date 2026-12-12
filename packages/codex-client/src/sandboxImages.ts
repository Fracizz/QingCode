import { extname, isImagePath } from './fileLocations'

export const SANDBOX_SCHEME = /^sandbox:/i
export const SANDBOX_IMAGE_ROOT = '/mnt/data'

/** 沙箱文件只接受固定根目录下的路径，并在解码每段路径后核对边界；返回相对根目录的路径。 */
export function sandboxFilePath(url: string): string | null {
  if (!SANDBOX_SCHEME.test(url)) return null
  const pathname = url.slice('sandbox:'.length)
  if (!pathname.startsWith(`${SANDBOX_IMAGE_ROOT}/`) || /[?#]/.test(pathname)) return null
  try {
    const parts = pathname.slice(SANDBOX_IMAGE_ROOT.length + 1).split('/').map((part) => decodeURIComponent(part))
    if (parts.some((part) => !part || part === '.' || part === '..' || /[:/\\\u0000-\u001f]/.test(part))) return null
    return parts.join('/')
  } catch {
    return null
  }
}

/** 沙箱图片在文件路径校验之外，只接受栅格格式。 */
export function sandboxImagePath(url: string): string | null {
  const path = sandboxFilePath(url)
  return path && /^\.(?:png|jpe?g|gif|webp)$/i.test(extname(path.split('/').at(-1) ?? '')) ? path : null
}

// 只用于手机的分块下载，网关不允许用此标识列目录、搜索或启动终端。
export const SANDBOX_DOWNLOAD_ID = 'qn-sandbox-download'

/** 已解码的绝对路径不能二次解码，避免改变带百分号的真实文件名。 */
export function sandboxRelativePath(path: string): string | null {
  if (!path.startsWith(SANDBOX_IMAGE_ROOT + '/')) return null
  const relative = path.slice(SANDBOX_IMAGE_ROOT.length + 1)
  return relative.split('/').some((part) => !part || part === '.' || part === '..' || /[:\\\u0000-\u001f]/.test(part))
    ? null : relative
}

export function isPdfPath(path: string): boolean {
  return /\.pdf$/i.test(path)
}

/** 未识别格式交给下载，避免把压缩包或安装包当作文本加载。 */
export function previewSandboxFile(path: string, pdfViewer: boolean): boolean {
  if (isPdfPath(path)) return pdfViewer
  return isImagePath(path) || /\.(?:md|markdown|mmd|mermaid|mdown|mkd|mdx|txt|log|csv|tsv|html?|xml|json[cl]?|ya?ml|toml|ini|conf|cfg|env|sql|diff|patch|css|scss|less|[cm]?[jt]sx?|vue|svelte|py|rb|php|java|kt|go|rs|swift|[ch](?:pp|xx)?|cs|sh|bash|zsh|ps1|bat|cmd|lua|r|dart|gradle|properties|tex|rst)$/i.test(path) ||
    /(?:^|\/)(?:Dockerfile|Makefile|README|LICENSE|\.gitignore)$/i.test(path)
}
