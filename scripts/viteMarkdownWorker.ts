import { createRequire } from 'node:module'

/** Markdown 解析依赖的 browser 导出使用 document，Worker 需走共享的无 DOM 导出。 */
export function markdownWorkerDependencies() {
  return {
    name: 'qn-markdown-worker-dependencies',
    enforce: 'pre' as const,
    config(_config: unknown, { command }: { command: string }) {
      // 开发时 Vite 的 Worker 与页面共用依赖预构建，需要在预构建前选择无 DOM 的导出。
      if (command === 'serve') return { resolve: { conditions: ['worker', 'module', 'browser', 'development|production'] } }
    },
    resolveId(id: string, importer?: string) {
      if (id !== 'decode-named-character-reference' || !importer) return
      return createRequire(importer).resolve(id)
    },
  }
}
