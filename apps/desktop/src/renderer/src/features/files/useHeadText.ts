import { useEffect, useState } from 'react'
import { sandboxRelativePath } from '@qn/codex-client'
import { isWithinPath, toWorkspaceRoot } from '../explorer/treeModel'
import { useGit, type GitRepoState } from '../git/gitStore'
import { serverCall } from '../workspace/serverCall'
import { readOnlyReason, toEditorText } from './editModel'
import { dirname } from './fileLinks'
import type { Tab } from './filesModel'

/** 提交里只存了 LFS 指针，与工作区的真实内容对比没有意义。 */
const LFS_POINTER = 'version https://git-lfs.github.com/spec/'

/** 文件所在仓库的提交位置。提交、切换分支、拉取，以及轮询发现的命令行提交都会改变它。 */
export function gitHeadKey(repos: Record<string, GitRepoState>, targetId: string, path: string): string {
  return Object.entries(repos).flatMap(([key, { status, branchStatus }]) => {
    const [target, cwd] = JSON.parse(key) as [string, string]
    if (target !== targetId || !isWithinPath(path, cwd)) return []
    return [[key, status?.head, branchStatus?.branch, branchStatus?.ahead, branchStatus?.behind].join(' ')]
  }).join('\n')
}

/**
 * 可编辑文件在 HEAD 里的内容，用作改动标记的基准。新文件、非 Git 目录、没有 git、
 * 旧 daemon 不支持、二进制或过大的旧版本都返回 null，界面不显示标记也不报错。读取中返回 undefined。
 */
export function useHeadText(tab: Tab): string | null | undefined {
  const { id, targetId, revision } = tab
  const path = toWorkspaceRoot(tab.path)
  const enabled = tab.status === 'ready' && readOnlyReason(tab) === null && sandboxRelativePath(path) === null
  const head = useGit((state) => enabled ? gitHeadKey(state.repos, targetId, path) : '')
  const [foreground, setForeground] = useState(0)
  const [base, setBase] = useState<{ id: string; text: string | null }>()

  useEffect(() => {
    const refresh = () => setForeground((count) => count + 1)
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])

  useEffect(() => {
    let alive = true
    void (async () => {
      let text: string | null = null
      if (enabled) {
        try {
          const old = await serverCall(targetId, 'git.show', { cwd: dirname(path), path })
          // git.show 保留 BOM，编辑器里的文本不含 BOM。
          if (old.exists && !old.binary && !old.content.startsWith(LFS_POINTER)) text = toEditorText(old.content).replace(/^\uFEFF/, '')
        } catch {
          // 读不到旧版本时不显示标记，回到前台或重新加载后会再试。
        }
      }
      if (alive) setBase((value) => value?.id === id && value.text === text ? value : { id, text })
    })()
    return () => { alive = false }
  }, [id, targetId, path, revision, enabled, head, foreground])

  return base?.id === id ? base.text : undefined
}
