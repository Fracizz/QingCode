import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import type { Plugin } from 'vite'
import { markdownWorkerDependencies } from '../../scripts/viteMarkdownWorker'

// 开发态由 vite dev server 注入 HMR 脚本，严格 CSP 会阻断；生产态保持 index.html 里的 CSP。
const devCspPlugin = (): Plugin => ({
  name: 'qn-dev-csp',
  apply: 'serve',
  transformIndexHtml(html) {
    return html.replace(
      /<meta http-equiv="Content-Security-Policy" content="[^"]*"/,
      '<meta http-equiv="Content-Security-Policy" content="default-src \'self\' \'unsafe-inline\' data: blob:; frame-src \'self\' blob: qn-html:; script-src \'self\' \'unsafe-inline\' \'unsafe-eval\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data:; connect-src \'self\' ws: wss: http://localhost:*"'
    )
  },
})

const r = (p: string) => resolve(__dirname, p)
const desktopRequire = createRequire(r('package.json'))
const updateDefines = {
  __QN_GITEE_RELEASE_REPOSITORY__: JSON.stringify(process.env.QINGCODE_GITEE_RELEASE_REPOSITORY ?? ''),
}

// 主进程构建完成后生成网页，现有桌面打包规则会把 out/main 一起收进安装包。
const mobileWebPlugin = (): Plugin => ({
  name: 'qn-mobile-web',
  apply: 'build',
  closeBundle() {
    const vite = resolve(desktopRequire.resolve('vite/package.json'), '../bin/vite.js')
    execFileSync(process.execPath, [vite, 'build', '--mode', 'browser', '--config', r('../mobile/web/vite.config.ts')], {
      cwd: r('../mobile'),
      stdio: 'inherit',
    })
  },
})

export default defineConfig({
  main: {
    define: updateDefines,
    plugins: [mobileWebPlugin()],
    build: {
      // 工作区包是 TS 源码必须打进产物，ssh2 及其子路径保持 external。
      externalizeDeps: { exclude: ['@qn/protocol', '@qn/codex-client'] },
      rolldownOptions: {
        input: {
          index: r('src/main/index.ts'),
          backend: r('src/backend/index.ts'),
        },
        output: {
          format: 'es',
          entryFileNames: '[name].js',
          chunkFileNames: 'chunks/[name]-[hash].js',
        },
      },
    },
  },
  preload: {
    build: {
      // sandbox:true 的 preload 只能是 CJS，用 .cjs 后缀避免 package.json 的 type:module 影响。
      rolldownOptions: {
        input: { index: r('src/preload/index.ts'), browserLogin: r('src/preload/browserLogin.ts') },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
          chunkFileNames: 'chunks/[name]-[hash].cjs',
        },
      },
    },
  },
  renderer: {
    define: { ...updateDefines, __QN_HUB_SERVER__: JSON.stringify(process.env.QINGCODE_HUB_SERVER ?? '') },
    plugins: [react(), tailwindcss(), devCspPlugin(), { ...markdownWorkerDependencies(), apply: 'serve' }],
    worker: { plugins: () => [markdownWorkerDependencies()] },
    build: { minify: true },
    server: process.env['QN_DEV_HOST'] ? { host: process.env['QN_DEV_HOST'] } : {},
  },
})
