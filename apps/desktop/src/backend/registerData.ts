import { backendConfig } from './config'
import { detectLegacy, importLegacyData } from './legacy/importLegacy'
import { defaultLegacyDbPath, isDefaultWindowsLegacyDb, purgeRetiredLegacyDirectory } from './legacy/readLegacyDb'
import {
  createProjectId,
  listProjects,
  readProjects,
  removeProject,
  upsertProject,
  writeProjects,
} from './projectStore'
import { RouterError, type BackendRouter } from './router'
import { pauseProjectSchedules, withProjectMutation } from './scheduleProjects'
import { removeSecret } from './secretStore'
import { readSavedTargetIds, readTargets } from './targetStore'

// T8：项目、凭据、旧版导入（projects.*、legacy.*、target.forgetSecret）。
const asRecord = (x: unknown): Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)
    ? x as Record<string, unknown>
    : {}

function requireId(params: unknown): string {
  const id = asRecord(params).id
  if (typeof id !== 'string' || id === '') {
    throw new RouterError('invalid_params', '缺少 id')
  }
  return id
}

export function removeRegisteredProject(router: BackendRouter, id: string, targetId?: string, authorized?: () => Promise<unknown>) {
  return withProjectMutation(async () => {
    await authorized?.()
    const current = await readProjects(backendConfig.userData)
    const project = current.find((item) => item.id === id && (targetId === undefined || item.targetId === targetId))
    if (!project) return false
    if (project.trusted || project.hasSchedules) await pauseProjectSchedules(router, project)
    await authorized?.()
    // 旧数据可能有重复 id，代理移除只影响发起连接里的记录。
    await writeProjects(backendConfig.userData, targetId === undefined
      ? removeProject(current, id)
      : current.filter((item) => item !== project))
    return true
  })
}

export function registerDataMethods(router: BackendRouter): void {
  router.register('projects.list', async (params) => {
    const { userData } = backendConfig
    const targetId = typeof params?.targetId === 'string' ? params.targetId : undefined
    const current = await readProjects(userData)
    const targetIds = await readSavedTargetIds(userData)
    if (!targetIds || current.every((project) => targetIds.has(project.targetId))) return listProjects(current, targetId)
    // 旧版移除连接只保存目标列表。持锁重读后清理遗留项目，避免覆盖并发保存。
    return withProjectMutation(async () => {
      const latest = await readProjects(userData)
      const registered = await readSavedTargetIds(userData)
      const remaining = registered ? latest.filter((project) => registered.has(project.targetId)) : latest
      if (remaining.length !== latest.length) await writeProjects(userData, remaining).catch(() => undefined)
      return listProjects(remaining, targetId)
    })
  })

  router.register('projects.save', (params) => withProjectMutation(async () => {
    const p = asRecord(params)
    const targetId = typeof p.targetId === 'string' ? p.targetId.trim() : ''
    const path = typeof p.path === 'string' ? p.path.trim() : ''
    if (targetId === '') throw new RouterError('invalid_params', '目标不能为空')
    if (path === '') throw new RouterError('invalid_params', '项目路径不能为空')
    if (!(await readTargets(backendConfig.userData)).some((target) => target.id === targetId)) {
      throw new RouterError('not_found', '目标不存在')
    }
    const id = typeof p.id === 'string' && p.id !== '' ? p.id : undefined
    const name = typeof p.name === 'string' ? p.name : undefined
    const trusted = typeof p.trusted === 'boolean' ? p.trusted : undefined
    const hidden = typeof p.hidden === 'boolean' ? p.hidden : undefined
    const current = await readProjects(backendConfig.userData)
    const { projects, project } = upsertProject(
      current,
      { id, targetId, name, path, trusted, hidden },
      createProjectId()
    )
    if (trusted === false) {
      const previous = current.find((item) => item.id === project.id && item.trusted)
      if (previous) await pauseProjectSchedules(router, previous)
    }
    await writeProjects(backendConfig.userData, projects)
    return project
  }))

  router.register('projects.remove', async (params) => {
    await removeRegisteredProject(router, requireId(params))
  })

  router.register('legacy.detect', (params) => {
    const path = typeof params?.path === 'string' ? params.path : undefined
    if (!path && isDefaultWindowsLegacyDb(defaultLegacyDbPath())) {
      return withProjectMutation(async () => {
        await purgeRetiredLegacyDirectory(backendConfig.userData).catch(() => undefined)
        return detectLegacy()
      })
    }
    return detectLegacy(path)
  })

  router.register('legacy.import', (params) => withProjectMutation(() => {
    const p = asRecord(params)
    const path = typeof p.path === 'string' ? p.path : undefined
    return importLegacyData({ path, includeSecrets: p.includeSecrets === true })
  }))

  router.register('target.forgetSecret', async (params) => {
    await removeSecret(requireId(params))
  })
}
