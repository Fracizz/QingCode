import { useEffect, useRef, useState } from 'react'
import { GitFork } from 'lucide-react'
import { t, watchGitWorkspace, workspaceBranch, type GitWorkspaceInfo } from '@qn/codex-client'

export function useGitWorkspace(scope: string, cwd: string | undefined, read: (path: string) => Promise<GitWorkspaceInfo | null>) {
  const key = cwd ? JSON.stringify([scope, cwd]) : null
  const ref = useRef<HTMLButtonElement>(null)
  const [result, setResult] = useState<{ key: string; info: GitWorkspaceInfo | null }>()
  const watch = useRef<ReturnType<typeof watchGitWorkspace> | null>(null)
  const latestRead = useRef(read)
  latestRead.current = read
  useEffect(() => {
    const row = ref.current
    if (!row || !key || !cwd) return
    let disposed = false
    let visible = typeof IntersectionObserver === 'undefined'
    const update = () => {
      if (disposed) return
      if (visible && !document.hidden) {
        watch.current ??= watchGitWorkspace(key, () => latestRead.current(cwd), (info) => setResult({ key, info }))
      } else {
        watch.current?.stop()
        watch.current = null
      }
    }
    const observer = visible ? null : new IntersectionObserver((entries) => {
      visible = !!entries.at(-1)?.isIntersecting
      update()
    })
    observer?.observe(row)
    document.addEventListener('visibilitychange', update)
    update()
    return () => {
      disposed = true
      observer?.disconnect()
      document.removeEventListener('visibilitychange', update)
      watch.current?.stop()
      watch.current = null
    }
  }, [key, cwd])
  const info = result?.key === key && result.info?.linked ? result.info : null
  return { ref, info, refresh: () => void watch.current?.refresh() }
}

export function GitWorkspaceIcon() {
  return <GitFork size={14} className="shrink-0 text-qn-accent"
    role="img" aria-hidden={false} aria-label={t('Git 关联工作树')} />
}

export function GitWorkspaceDetails({ info }: { info: GitWorkspaceInfo }) {
  return <span className="grid min-w-0 gap-1 text-xs wrap-anywhere text-qn-muted">
    <span className="flex items-center gap-1.5">
      <GitWorkspaceIcon />
      <span>{t('Git 关联工作树')} · <span className="font-medium text-qn-text">{workspaceBranch(info)}</span></span>
    </span>
    <span className="font-mono">{info.root}</span>
  </span>
}
