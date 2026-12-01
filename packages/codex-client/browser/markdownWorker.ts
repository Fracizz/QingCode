/** 用 react-markdown 的 rehype 插件取出和还原解析树，组件映射和链接策略仍由两端决定。 */
type MarkdownRoot = { children: unknown[] }
export type MarkdownTree = string
type ParseRequest = { id: number; text: string }
type ParseResult = { id: number; tree: MarkdownTree | null }

export function registerMarkdownWorker(parse: (text: string, capture: (tree: MarkdownRoot) => void) => void): void {
  const scope = self as unknown as {
    onmessage: ((event: MessageEvent<ParseRequest>) => void) | null
    postMessage: (message: ParseResult) => void
  }
  scope.onmessage = ({ data: { id, text } }) => {
    let tree: MarkdownTree | null = null
    try {
      parse(text, (root) => { tree = JSON.stringify(root.children) })
    } catch {
      // 让页面按原有 Markdown 路径处理失败。
    }
    scope.postMessage({ id, tree })
  }
}

export function markdownTreePlugin(tree: MarkdownTree) {
  return () => (root: MarkdownRoot) => {
    // react-markdown 会原地修改链接属性和 HTML 节点，每次渲染使用独立的树。
    root.children = JSON.parse(tree) as unknown[]
  }
}

/** 首次遇到长回复才创建 Worker，多个同时打开的历史回复复用同一线程。 */
export function createMarkdownParser(createWorker: () => Worker) {
  type Pending = { resolve: (tree: MarkdownTree | null) => void; deadline: ReturnType<typeof setTimeout> }
  const pending = new Map<number, Pending>()
  let nextId = 0
  let worker: Worker | undefined
  let unavailable = false

  const reset = () => {
    worker?.terminate()
    worker = undefined
    for (const { resolve, deadline } of pending.values()) {
      clearTimeout(deadline)
      resolve(null)
    }
    pending.clear()
  }

  return (text: string): Promise<MarkdownTree | null> => {
    if (unavailable || typeof Worker === 'undefined') return Promise.resolve(null)
    if (!worker) {
      try {
        worker = createWorker()
      } catch {
        unavailable = true
        return Promise.resolve(null)
      }
      worker.onmessage = ({ data }: MessageEvent<ParseResult>) => {
        const request = pending.get(data.id)
        if (!request) return
        pending.delete(data.id)
        clearTimeout(request.deadline)
        request.resolve(data.tree)
      }
      worker.onerror = () => {
        unavailable = true
        reset()
      }
    }
    const id = ++nextId
    return new Promise((resolve) => {
      pending.set(id, { resolve, deadline: setTimeout(reset, 10_000) })
      worker!.postMessage({ id, text } satisfies ParseRequest)
    })
  }
}
