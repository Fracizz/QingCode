import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join } from 'node:path'
import { normalizeMobileWebOrigin } from '../../shared/mobileWeb'
import { sendError } from './gatewayHttp'
import { sendMobileWebPage } from './gatewayWebPage'

const SECURE_COOKIE = '__Host-qn-mobile'
const HTTP_COOKIE = 'qn-mobile'
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
}

export function webHostMatches(req: IncomingMessage, origin: string): boolean {
  const host = req.headers.host
  // 反向代理需保留外部 Host。转发头不能替代设置里的来源。
  const scheme = origin.startsWith('https:') ? 'https' : 'http'
  return Boolean(origin && host && normalizeMobileWebOrigin(`${scheme}://${host}`) === origin)
}

function cookieName(origin: string): string {
  const { protocol, port } = new URL(origin)
  const base = protocol === 'https:' ? SECURE_COOKIE : HTTP_COOKIE
  // Cookie 不按端口隔离。不同端口上的网关各用自己的名称，避免登录覆盖。
  return port ? `${base}-${port}` : base
}

export function readWebCookie(req: IncomingMessage, origin: string): string | null {
  const name = cookieName(origin)
  const cookie = req.headers.cookie?.split(';').map((value) => value.trim())
    .find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1)
  return cookie && /^[a-f0-9]{64}$/.test(cookie) ? cookie : null
}

export function webCookie(token: string | null, origin: string): string {
  const attrs = origin.startsWith('https:') ? 'Path=/; HttpOnly; Secure' : 'Path=/web; HttpOnly'
  return `${cookieName(origin)}=${token ?? ''}; ${attrs}; SameSite=Strict; Max-Age=${token ? COOKIE_MAX_AGE : 0}`
}

function acceptsGzip(value: string | undefined): boolean {
  let wildcard = false
  for (const part of value?.toLowerCase().split(',') ?? []) {
    const [coding, ...params] = part.trim().split(';')
    const quality = params.find((param) => param.trim().startsWith('q='))?.trim().slice(2)
    const allowed = quality === undefined || (Number(quality) > 0 && Number(quality) <= 1)
    if (coding?.trim() === 'gzip') return allowed
    if (coding?.trim() === '*') wildcard = allowed
  }
  return wildcard
}

export async function serveMobileWeb(req: IncomingMessage, res: ServerResponse, path: string, root: string): Promise<void> {
  const asset = path === '/web/' ? 'index.html' : path.slice('/web/'.length)
  const isBundleAsset = /^assets\/[\w-]+\.(?:js|css|png)$/.test(asset)
  if (path !== '/web' && path !== '/web/' && asset !== 'manifest.webmanifest' && asset !== 'icon.png' && asset !== 'push-sw.js' && !isBundleAsset) {
    return sendError(res, 404, 'not_found', '手机网关路由不存在')
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendError(res, 405, 'method_not_allowed', '请求方法不被允许', { Allow: 'GET, HEAD' })
  }
  if (path === '/web') {
    res.writeHead(308, { Location: '/web/', 'Cache-Control': 'no-store' }).end()
    return
  }
  const compressible = isBundleAsset && /\.(?:js|css)$/.test(asset)
  const gzip = root && compressible && acceptsGzip(req.headers['accept-encoding'])
    ? await readFile(join(root, asset + '.gz')).catch(() => null) : null
  const data = gzip ?? (root ? await readFile(join(root, asset)).catch(() => null) : null)
  if (!data) {
    if (asset === 'index.html') return sendMobileWebPage(req, res, 503)
    return sendError(res, root ? 404 : 503, 'web_unavailable', '手机网页资源不可用')
  }
  res.writeHead(200, {
    'Content-Type': CONTENT_TYPES[extname(asset)]!,
    'Content-Length': data.length,
    ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
    ...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
    'Cache-Control': isBundleAsset ? 'public, max-age=31536000, immutable' : 'no-store',
    'Content-Security-Policy': "default-src 'self'; frame-src 'self' blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    // WebKit 在 no-referrer 下给同源 POST 发 Origin: null，iOS 会被来源校验拒绝。
    'Referrer-Policy': 'same-origin',
  }).end(req.method === 'HEAD' ? undefined : data)
}
