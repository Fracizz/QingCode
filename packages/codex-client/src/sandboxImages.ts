import { extname } from './fileLocations'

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
