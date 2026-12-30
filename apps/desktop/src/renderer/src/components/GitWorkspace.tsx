import { useEffect, useRef, useState } from 'react'
import { FolderGit2, GitFork } from 'lucide-react'
import { watchGitWorkspace, workspaceBranch, workspaceLabel, type GitWorkspaceInfo } from '@qn/codex-client'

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
  return { ref, info: result?.key === key ? result.info : null, refresh: () => void watch.current?.refresh() }
}

export function GitWorkspaceIcon({ info }: { info: GitWorkspaceInfo }) {
  const Icon = info.linked ? GitFork : FolderGit2
  return <Icon size={14} className={info.linked ? 'shrink-0 text-qn-accent' : 'shrink-0 text-qn-muted'}
    role="img" aria-hidden={false} aria-label={workspaceLabel(info)} />
}

export function GitWorkspaceDetails({ info }: { info: GitWorkspaceInfo }) {
  return <span className="grid min-w-0 gap-1 text-xs wrap-anywhere text-qn-muted">
    <span className="flex items-center gap-1.5">
      <GitWorkspaceIcon info={info} />
      <span>{workspaceLabel(info)} · <span className="font-medium text-qn-text">{workspaceBranch(info)}</span></span>
    </span>
    <span className="font-mono">{info.root}</span>
  </span>
}
