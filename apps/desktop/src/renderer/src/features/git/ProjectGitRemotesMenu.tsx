import { useEffect, useRef, useState } from 'react'
import { Link } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { Project } from '../../../../shared/backendApi'
import { LoadingIcon } from '../../components/LoadingIcon'
import { MenuGroup, MenuLabel, MenuSub, MenuSubContent, MenuSubTrigger } from '../../components/primitives'
import { GitRemoteItems } from './GitRemoteItems'
import { knownRepoDirs, readRepoRemotes, scanRepoDirs, type RepoRemotes } from './projectRemotes'

/** 项目菜单里的「复制 Git 地址」：展开时读取，列出项目涉及的全部仓库及其远端。 */
export function ProjectGitRemotesMenu({ project, members, disabled }: {
  project: Project
  members: readonly Project[]
  disabled: boolean
}) {
  return (
    <MenuSub>
      <MenuSubTrigger icon={<Link size={14} />} disabled={disabled}>{t('复制 Git 地址')}</MenuSubTrigger>
      <MenuSubContent className="qn-scroll max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))] w-80 max-w-[calc(100vw-1rem)] overflow-y-auto">
        <ProjectRemotes project={project} members={members} />
      </MenuSubContent>
    </MenuSub>
  )
}

function ProjectRemotes({ project, members }: { project: Project; members: readonly Project[] }) {
  const [repos, setRepos] = useState<RepoRemotes[]>([])
  const [loading, setLoading] = useState(true)
  const [truncated, setTruncated] = useState(false)
  // 子菜单每次展开都会重新挂载，只按展开时的项目读取一次，列表刷新不重复扫描。
  const source = useRef({ project, members })

  useEffect(() => {
    const request = new AbortController()
    const { project, members } = source.current
    const append = async (dirs: Parameters<typeof readRepoRemotes>[1]) => {
      const found = await readRepoRemotes(project.targetId, dirs, request.signal)
      if (!request.signal.aborted) setRepos((current) => [...current, ...found])
    }
    const load = async () => {
      const known = knownRepoDirs(project, members)
      // 扫描大目录可能要几秒，先显示已知仓库，扫描结果接在后面。
      const scan = scanRepoDirs(project, known)
      await append(known)
      const { dirs, truncated } = await scan
      await append(dirs)
      if (request.signal.aborted) return
      setTruncated(truncated)
      setLoading(false)
    }
    void load()
    return () => request.abort()
  }, [])

  const [only] = repos
  const showNames = repos.length > 1 || (!!only && only.path !== project.path)
  return (
    <>
      {repos.map((repo) => (
        <MenuGroup key={repo.path} aria-label={repo.name}>
          {showNames && <MenuLabel className="break-all" data-qn-tip={repo.path}>{repo.name}</MenuLabel>}
          <GitRemoteItems remotes={repo.remotes} />
          {repo.remotes.length === 0 && (
            <p className="px-2.5 py-1.5 text-ui-sm text-qn-muted">{repo.error ?? t('未配置远端地址')}</p>
          )}
        </MenuGroup>
      ))}
      {loading && (
        <p role="status" className="flex items-center gap-2 px-2.5 py-1.5 text-ui-sm text-qn-muted">
          <LoadingIcon size={14} />{t('正在查找 Git 仓库…')}
        </p>
      )}
      {!loading && repos.length === 0 && (
        <p role="status" className="px-2.5 py-1.5 text-ui-sm text-qn-muted">{t('此项目中没有 Git 仓库')}</p>
      )}
      {truncated && <p className="px-2.5 py-1.5 text-ui-sm text-qn-warn">{t('目录较大，可能还有仓库未列出')}</p>}
    </>
  )
}
