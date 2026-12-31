import { RouterError } from './router'

type Project = { path: string; trusted?: boolean; hidden?: boolean }
type Preferences = { codex?: { configDir?: string }; claude?: { configDir?: string } }

/** 仅允许搜索当前目标上已添加且可访问的项目。配置目录永远由电脑提供。 */
export function scopedThreadParams(method: string, raw: unknown, projects: Project[], preferences?: Preferences) {
  const args = raw as Record<string, unknown> | undefined
  const paths = new Set(projects.filter((item) => item.trusted && !item.hidden).map((item) => item.path))
  const cwds = method === 'thread.search' ? args?.cwds : [args?.cwd]
  if (!Array.isArray(cwds) || !cwds.length || !cwds.every((dir) => paths.has(dir))) {
    throw new RouterError('forbidden', '请先打开并信任项目')
  }
  if (method === 'git.workspaceInfo') return { cwd: args?.cwd }
  if (method === 'git.worktree.landed') return { cwd: args?.cwd, id: args?.id, targetRef: args?.targetRef }
  if (method !== 'thread.search') return { cwd: args?.cwd, id: args?.id, ...(typeof args?.failureFor === 'string' ? { failureFor: args.failureFor } : {}) }
  return { cwds, query: args?.query, searchId: args?.searchId, next: args?.next === true,
    codexHome: preferences?.codex?.configDir?.trim() || undefined,
    claudeConfigDir: preferences?.claude?.configDir?.trim() || undefined }
}
