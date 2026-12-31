import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { markdownWorkerDependencies } from '../../../scripts/viteMarkdownWorker'

const webRoot = dirname(fileURLToPath(import.meta.url))
const desktopRequire = createRequire(resolve(webRoot, '../../desktop/package.json'))

// 终端与图标（xterm、lucide）和桌面共用同一份依赖，图标因此与电脑版一致；pnpm 隔离安装时从桌面包解析。
const terminalAliases = ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-search', '@xterm/addon-unicode11', '@xterm/addon-webgl', 'lucide-react']
  .map((name) => {
    const manifest = desktopRequire.resolve(`${name}/package.json`)
    const { module, main } = desktopRequire(manifest) as { module?: string; main: string }
    return { find: new RegExp(`^${name}$`), replacement: resolve(dirname(manifest), module ?? main) }
  })

// T12 用 shouldInterceptRequest 直接喂本地资源，响应里没有 CORS 头；去掉 crossorigin 避免真机上被 CORS 拦下。
const stripCrossOrigin = (): Plugin => ({
  name: 'qn-strip-crossorigin',
  apply: 'build',
  transformIndexHtml: {
    order: 'post',
    handler(html: string): string {
      return html.replace(/\s+crossorigin(?:="[^"]*")?/g, '')
    },
  },
})

const webAppMetadata = (): Plugin => ({
  name: 'qn-web-app-metadata',
  transformIndexHtml: {
    // 暗色标签图标走 Vite 内容哈希，避免网关对 assets 的长期缓存保留旧图。
    order: 'pre',
    handler(html) {
      return {
        html: html.replace(', maximum-scale=1, user-scalable=no', ''),
        tags: [
          { tag: 'link', attrs: { rel: 'icon', type: 'image/png', sizes: '512x512', href: '/web/icon.png' } },
          { tag: 'link', attrs: { rel: 'icon', type: 'image/png', sizes: '512x512', href: '../../../branding/icon-dark-512.png', media: '(prefers-color-scheme: dark)' } },
          { tag: 'link', attrs: { rel: 'manifest', href: '/web/manifest.webmanifest' } },
          { tag: 'link', attrs: { rel: 'apple-touch-icon', href: '/web/icon-home.png' } },
        ],
      }
    },
  },
  generateBundle: { order: 'post', handler(_, bundle) {
    for (const asset of Object.values(bundle)) {
      if (!/^assets\/[\w-]+\.(?:js|css)$/.test(asset.fileName)) continue
      const source = asset.type === 'chunk' ? asset.code : asset.source
      this.emitFile({ type: 'asset', fileName: asset.fileName + '.gz', source: gzipSync(source) })
    }
    this.emitFile({ type: 'asset', fileName: 'icon.png', source: readFileSync(resolve(webRoot, '../../../branding/icon-512.png')) })
    this.emitFile({ type: 'asset', fileName: 'icon-home.png', source: readFileSync(resolve(webRoot, '../../../branding/icon-home-512.png')) })
    this.emitFile({ type: 'asset', fileName: 'push-sw.js', source: readFileSync(resolve(webRoot, 'push-sw.js')) })
    this.emitFile({
      type: 'asset', fileName: 'manifest.webmanifest', source: JSON.stringify({
        name: 'QingCode', short_name: 'QingCode', id: '/web/', start_url: '/web/', scope: '/web/', display: 'standalone',
        icons: [
          { src: 'icon.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          // 系统会自行裁切主屏图标，单独提供铺满的版本。
          { src: 'icon-home.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      }),
    })
  } },
})

export default defineConfig(({ mode }) => {
  const browser = mode === 'browser'
  return {
    root: webRoot,
    define: {
      __QN_HUB_SERVER__: JSON.stringify(browser ? '' : process.env.QINGCODE_HUB_SERVER ?? ''),
      __QN_GITEE_RELEASE_REPOSITORY__: JSON.stringify(process.env.QINGCODE_GITEE_RELEASE_REPOSITORY ?? ''),
    },
    // APK 里页面从 assets/web/index.html 加载，资源必须走相对路径。
    base: browser ? '/web/' : './',
    plugins: [react(), tailwindcss(), browser ? webAppMetadata() : stripCrossOrigin(), { ...markdownWorkerDependencies(), apply: 'serve' }],
    worker: { plugins: () => [markdownWorkerDependencies()] },
    resolve: {
      // lucide 从桌面包解析，强制共用同一份 React，避免出现两份运行时。
      dedupe: ['react', 'react-dom'],
      alias: [
        { find: '@xterm/xterm/css/xterm.css', replacement: desktopRequire.resolve('@xterm/xterm/css/xterm.css') },
        ...terminalAliases,
      ],
    },
    build: {
      outDir: resolve(webRoot, browser ? '../../desktop/out/main/mobile-web' : '../android/assets/web'),
      emptyOutDir: true,
      target: browser ? 'safari16.4' : 'es2022',
      // 共用样式按 Safari 的兼容目标生成，避免两种 JS 构建目标产出不同的 CSS。
      cssTarget: 'safari16.4',
    },
  }
})
