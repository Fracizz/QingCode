import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** 内容不足一屏半时继续补读，贴底后「查看更早消息」就不会留在首屏。 */
const FILL_SCREENS = 1.5
/** 单轮可能有数千条工具记录，全部折叠成一行。连续补读到上限仍不够时交给用户手动翻页。 */
const MAX_PAGES = 5

/**
 * 历史按条数分页，一整页工具记录可能只折叠成一行。停在最新消息且内容不足时自动向前补读。
 * 返回 true 表示还在补读，界面据此先不显示翻页按钮。
 */
export function useTerminalHistoryFill({ scrollRef, enabled, cursor, entries, load }: {
  scrollRef: RefObject<HTMLElement | null>
  enabled: boolean
  /** 更早一页的游标，没有更早记录时为空。 */
  cursor: string | undefined
  entries: readonly unknown[]
  load: () => Promise<void> | undefined
}): boolean {
  const [settled, setSettled] = useState(false)
  const [loading, setLoading] = useState(false)
  const pages = useRef(0)
  // 读取失败时游标不变，同一页只自动尝试一次。
  const attempted = useRef<string>(undefined)

  useLayoutEffect(() => {
    if (!enabled || !cursor || loading) return
    const node = scrollRef.current
    const height = node?.clientHeight ?? 0
    const short = !!node && height > 0 && node.scrollHeight < height * FILL_SCREENS &&
      node.scrollHeight - node.scrollTop - height <= 56
    if (!short) pages.current = 0
    if (!short || attempted.current === cursor || pages.current >= MAX_PAGES) {
      setSettled(true)
      return
    }
    attempted.current = cursor
    pages.current++
    setSettled(false)
    setLoading(true)
    void Promise.resolve(load()).catch(() => {}).finally(() => setLoading(false))
  }, [enabled, cursor, entries, loading])

  return enabled && !!cursor && !settled
}
