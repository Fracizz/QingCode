import type { GitWorkspaceInfo } from '../../protocol/src/workspace'
import { t } from '../../protocol/src/i18n'
import { projectPathKey } from './fileLocations'

export type { GitWorkspaceInfo }

// Preserve the registered spelling for equivalent Windows and SFTP paths.
export function workspaceCwd(project: string, cwd: string) {
  return !cwd || cwd === project || projectPathKey(project) === projectPathKey(cwd) ? project : cwd
}

export function workspaceLabel(info: GitWorkspaceInfo) {
  return info.linked ? t('Git 关联工作树') : t('Git 仓库')
}

export function workspaceBranch(info: GitWorkspaceInfo) {
  return info.branch ?? t('分离 HEAD')
}

type Listener = (value: GitWorkspaceInfo | null) => void
type Watch = {
  listeners: Set<Listener>
  value: GitWorkspaceInfo | null
  pending: boolean
  checked?: number
}

const watches = new Map<string, Watch>()

// Rows across agents share one read per connection, target and project.
// Keep results only while the project has visible subscribers.
export function watchGitWorkspace(key: string, read: () => Promise<GitWorkspaceInfo | null>, notify: Listener) {
  const watch: Watch = watches.get(key) ?? { listeners: new Set(), value: null, pending: false }
  watches.set(key, watch)
  watch.listeners.add(notify)
  if (watch.checked !== undefined) notify(watch.value)

  async function refresh() {
    if (watch.pending || (watch.checked !== undefined && Date.now() - watch.checked < 3000)) return
    const previous = watch.value
    watch.pending = true
    try {
      watch.value = await read()
    } catch {
      // Older targets may not implement this optional query.
      watch.value = null
    } finally {
      watch.pending = false
      watch.checked = Date.now()
    }
    if (previous && watch.value && previous.root === watch.value.root &&
      previous.branch === watch.value.branch && previous.linked === watch.value.linked) return
    for (const listener of watch.listeners) listener(watch.value)
  }
  void refresh()
  return {
    refresh,
    stop() {
      watch.listeners.delete(notify)
      if (!watch.listeners.size) watches.delete(key)
    },
  }
}
