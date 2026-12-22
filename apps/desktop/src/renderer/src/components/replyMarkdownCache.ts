import type { MarkdownTree } from '@qn/codex-client/browser/markdownWorker'

/** 仅缓存与项目无关的解析树，重新挂载后仍由当前目标处理路径、图片和链接。 */
export function createReplyMarkdownCache(parse: (text: string) => Promise<MarkdownTree | null>) {
  const trees = new Map<string, MarkdownTree>()
  const pending = new Map<string, Promise<MarkdownTree | null>>()
  let size = 0
  const get = (text: string) => {
    const tree = trees.get(text)
    if (tree !== undefined) {
      trees.delete(text)
      trees.set(text, tree)
    }
    return tree
  }
  const save = (text: string, tree: MarkdownTree) => {
    // 同时限制条数和字符串总长（约 4 MiB UTF-16），单条超长回复不挤掉整批历史。
    const length = text.length + tree.length
    if (length > 512 * 1024 || trees.has(text)) return
    trees.set(text, tree)
    size += length
    while (trees.size > 256 || size > 2 * 1024 * 1024) {
      const [oldest, value] = trees.entries().next().value!
      trees.delete(oldest)
      size -= oldest.length + value.length
    }
  }
  const load = (text: string) => {
    const cached = get(text)
    if (cached !== undefined) return Promise.resolve(cached)
    const running = pending.get(text)
    if (running) return running
    const job = parse(text).catch(() => null).then((tree) => {
      if (tree !== null) save(text, tree)
      return tree
    }).finally(() => pending.delete(text))
    pending.set(text, job)
    return job
  }
  return { get, save, load }
}
