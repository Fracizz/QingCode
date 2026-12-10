import { PROJECT_EXTRA_DIRS_METHOD, type ProjectExtraDirsEntry } from '@qn/protocol'
import type { Project } from '../shared/backendApi'

/**
 * 某个目标上全部项目的附加目录。未信任的项目只能用默认权限，不交出附加目录；
 * 没有附加目录的项目也发送空列表，清掉离线期间已删除的设置。
 */
export function extraDirsEntries(projects: readonly Project[], targetId: string): ProjectExtraDirsEntry[] {
  return projects
    .filter((project) => project.targetId === targetId)
    .map((project) => ({ cwd: project.path, dirs: project.trusted ? project.extraDirs ?? [] : [] }))
}

export type ExtraDirsRequest = (method: string, params: unknown) => Promise<unknown>

/** 把附加目录同步到目标机 daemon。旧版 daemon 没有该方法时静默跳过，对话照常以主项目工作。 */
export async function syncProjectExtraDirs(request: ExtraDirsRequest, entries: ProjectExtraDirsEntry[]): Promise<void> {
  if (entries.length === 0) return
  try {
    await request(PROJECT_EXTRA_DIRS_METHOD, { entries })
  } catch (error) {
    const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
    if (code === 'method') return
    throw error
  }
}
