import { extname } from './fileLocations'

export const SANDBOX_SCHEME = /^sandbox:/i
export const SANDBOX_IMAGE_ROOT = '/mnt/data'

/** 沙箱图片只接受固定根目录下的栅格文件，并在解码每段路径后核对边界。 */
export function sandboxImagePath(url: string): string | null {
  if (!SANDBOX_SCHEME.test(url)) return null
  const pathname = url.slice('sandbox:'.length)
  if (!pathname.startsWith(`${SANDBOX_IMAGE_ROOT}/`) || /[?#]/.test(pathname)) return null
  try {
    const parts = pathname.slice(SANDBOX_IMAGE_ROOT.length + 1).split('/').map((part) => decodeURIComponent(part))
    if (parts.some((part) => !part || part === '.' || part === '..' || /[:/\\\u0000-\u001f]/.test(part))) return null
    return /^\.(?:png|jpe?g|gif|webp)$/i.test(extname(parts.at(-1) ?? '')) ? parts.join('/') : null
  } catch {
    return null
  }
}
