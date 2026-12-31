import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join } from 'node:path'
import { MOBILE_HTML_CSP } from '@qn/codex-client'
import { normalizeMobileWebOrigin } from '../../shared/mobileWeb'
import { acceptsGzip, sendError } from './gatewayHttp'
import { sendMobileWebPage } from './gatewayWebPage'

const SECURE_COOKIE = '__Host-qn-mobile'
const HTTP_COOKIE = 'qn-mobile'
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60
// srcdoc 会继承手机网页的 script-src 'self'。单独响应只在不透明源中运行内联脚本，
// 预览文件通过一次性端口交给该文档，不经网关上传，也不会发给后续导航的页面。
const HTML_PREVIEW = `<!doctype html><meta charset="utf-8"><script>
if (parent !== window) {
  const channel = new MessageChannel()
  channel.port1.onmessage = ({ data }) => {
    channel.port1.close()
    document.open()
    document.write(data)
    document.close()
  }
  parent.postMessage('qn-html-preview', location.origin, [channel.port2])
}
</script>`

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

export async function serveMobileWeb(req: IncomingMessage, res: ServerResponse, path: string, root: string, hub: boolean): Promise<void> {
  const asset = path === '/web/' ? 'index.html' : path.slice('/web/'.length)
  const isRootAsset = ['manifest.webmanifest', 'icon.png', 'icon-home.png', 'push-sw.js'].includes(asset)
  const isBundleAsset = /^assets\/[\w-]+\.(?:js|css|png)$/.test(asset)
  if (path !== '/web' && path !== '/web/' && path !== '/web/html-preview' && !isRootAsset && !isBundleAsset) {
    return sendError(res, 404, 'not_found', '手机网关路由不存在')
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendError(res, 405, 'method_not_allowed', '请求方法不被允许', { Allow: 'GET, HEAD' })
  }
  if (path === '/web') {
    res.writeHead(308, { Location: '/web/', 'Cache-Control': 'no-store' }).end()
    return
  }
  if (path === '/web/html-preview') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `sandbox allow-scripts; frame-ancestors 'self'; ${MOBILE_HTML_CSP}`,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    }).end(req.method === 'HEAD' ? undefined : HTML_PREVIEW)
    return
  }
  const compressible = isBundleAsset && /\.(?:js|css)$/.test(asset)
  const gzip = root && compressible && acceptsGzip(req.headers['accept-encoding'])
    ? await readFile(join(root, asset + '.gz')).catch(() => null) : null
  let data = gzip ?? (root ? await readFile(join(root, asset)).catch(() => null) : null)
  if (!data) {
    if (asset === 'index.html') return sendMobileWebPage(req, res, 503)
    return sendError(res, root ? 404 : 503, 'web_unavailable', '手机网页资源不可用')
  }
  if (hub && asset === 'index.html') {
    data = Buffer.from(data.toString().replace('</head>', '<meta name="qingcode-hub" content="true"></head>'))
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
