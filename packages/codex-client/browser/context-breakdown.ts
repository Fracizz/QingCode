import { readContextBreakdown, type CodexRpcLike, type ContextBreakdown } from '../src'

type Hooks = {
  useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => void
  useState: <T>(value: T) => [T, (value: T | ((previous: T) => T)) => void]
}

// React 由宿主提供，与子代理记录相同。
export function createUseContextBreakdown({ useEffect, useState }: Hooks) {
  /** 打开用量详情时读取一次，之后随用量更新重读。换对话时不沿用上一个对话的结果。 */
  return function useContextBreakdown(rpc: CodexRpcLike | null | undefined, threadId: string | null | undefined, revision: unknown): ContextBreakdown | null {
    const [result, setResult] = useState<{ rpc: CodexRpcLike; threadId: string; data: ContextBreakdown | null } | null>(null)
    useEffect(() => {
      if (!rpc || !threadId) return
      let current = true
      void readContextBreakdown(rpc, threadId).then((data) => {
        if (current) setResult({ rpc, threadId, data })
      })
      return () => { current = false }
    }, [rpc, threadId, revision])
    return result && result.rpc === rpc && result.threadId === threadId ? result.data : null
  }
}
