import { useEffect, useMemo, useState, type RefObject } from 'react'
import { buildGitDecorations, type GitDecorations } from './gitDecorations'
import { repoKey } from './gitModel'
import { startGitPolling, useGit } from './gitStore'

/** 文件树的 Git 标识。仅在容器可见时读取状态，普通目录返回 null。 */
export function useGitDecorations(
  targetId: string,
  cwd: string,
  container: RefObject<HTMLElement | null>,
): GitDecorations | null {
  const key = repoKey(targetId, cwd)
  const status = useGit((s) => s.repos[key]?.status ?? null)
  const refresh = useGit((s) => s.refresh)
  const [visible, setVisible] = useState(true)

  // CSS 隐藏（切到其他侧栏页）时停止刷新，大仓库的 git status 开销不小。
  useEffect(() => {
    const node = container.current
    if (!node || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      setVisible(entries.at(-1)?.isIntersecting ?? true)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [container])

  useEffect(() => {
    if (!visible) return
    const stop = startGitPolling(targetId, cwd, 'tree')
    void refresh(targetId, cwd, false)
    return stop
  }, [targetId, cwd, visible, refresh])

  return useMemo(() => (status ? buildGitDecorations(status) : null), [status])
}
