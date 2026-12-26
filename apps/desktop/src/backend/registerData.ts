import { isAbsolute } from 'node:path'
import { parseMobileProjectAdd } from '@qn/protocol'
import { LOCAL_TARGET, type Project } from '../shared/backendApi'
import { backendConfig } from './config'
import { detectLegacy, importLegacyData } from './legacy/importLegacy'
import { defaultLegacyDbPath, isDefaultWindowsLegacyDb, purgeRetiredLegacyDirectory } from './legacy/readLegacyDb'
import {
  comparablePath,
  createProjectId,
  listProjects,
  readProjects,
  removeProject,
  upsertProject,
  upsertProjectGroup,
  writeProjects,
} from './projectStore'
import { defaultProjectSourcePaths, isDirectory, scanProjectSources } from './projectSources'
import { extraDirsEntries, syncProjectExtraDirs } from './projectExtraDirs'
import { RouterError, type BackendRouter } from './router'
import { isSharedProjectTarget, pauseProjectSchedules, withProjectMutation } from './scheduleProjects'
import { removeSecret } from './secretStore'
import { readAppSettings } from './settings/settingsStore'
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

/**
 * 保存后把附加目录同步给 daemon，不占用项目写锁。目标未连接时等下次连接再同步，不影响保存。
 */
export async function syncTargetExtraDirs(router: BackendRouter, targetId: string, projects: readonly Project[]): Promise<void> {
  await syncProjectExtraDirs(
    (method, params) => router.invoke('server.req', { targetId, method, params }),
    extraDirsEntries(projects, targetId),
  ).catch(() => undefined)
}

export function removeRegisteredProject(router: BackendRouter, id: string, targetId?: string, authorized?: () => Promise<unknown>, visiblePath?: string) {
  return withProjectMutation(async () => {
    await authorized?.()
    const current = await readProjects(backendConfig.userData)
    const project = current.find((item) => item.id === id && (targetId === undefined || item.targetId === targetId))
    if (!project || (visiblePath !== undefined && (project.hidden || project.path !== visiblePath))) return false
    const shared = await isSharedProjectTarget(project.targetId)
    if (!shared && (project.trusted || project.hasSchedules)) await pauseProjectSchedules(router, project)
    await authorized?.()
    // 旧数据可能有重复 id，代理移除只影响发起连接里的记录。
    await writeProjects(backendConfig.userData, targetId === undefined
      ? removeProject(current, id)
      : current.filter((item) => item !== project))
    if (project.extraDirs && !shared) {
      void syncTargetExtraDirs(router, project.targetId, [{ ...project, extraDirs: [] }])
    }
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
    // 只支持移出项目组；加入项目组走 projects.importGroup，由它校验目录关系。
    const groupId = p.groupId === null ? null : undefined
    const extraDirs = p.extraDirs === undefined ? undefined : Array.isArray(p.extraDirs) ? p.extraDirs : null
    if (extraDirs === null) throw new RouterError('invalid_params', '附加目录必须是路径列表')
    const current = await readProjects(backendConfig.userData)
    const { projects, project } = upsertProject(
      current,
      { id, targetId, name, path, trusted, hidden, groupId, ...(extraDirs ? { extraDirs } : {}) },
      createProjectId()
    )
    if (trusted === false) {
      const previous = current.find((item) => item.id === project.id && item.trusted)
      if (previous) await pauseProjectSchedules(router, previous)
    }
    await writeProjects(backendConfig.userData, projects)
    const previous = current.find((item) => item.id === project.id)
    // 附加目录或信任变化都会改变交给 Agent 的目录。
    if (JSON.stringify(previous?.extraDirs ?? []) !== JSON.stringify(project.extraDirs ?? []) ||
      (previous?.trusted ?? false) !== project.trusted) {
      if (project.extraDirs || previous?.extraDirs) void syncTargetExtraDirs(router, targetId, [project])
    }
    if (previous ? previous.hidden !== project.hidden || previous.trusted !== project.trusted || previous.name !== project.name
      : hidden === false) router.emit('projects.changed', { targetId })
    return project
  }))

  router.register('projects.importGroup', (params) => withProjectMutation(async () => {
    const p = asRecord(params)
    const targetId = typeof p.targetId === 'string' ? p.targetId.trim() : ''
    const path = typeof p.path === 'string' ? p.path.trim() : ''
    const memberPaths = Array.isArray(p.memberPaths)
      ? p.memberPaths.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      : []
    if (targetId === '') throw new RouterError('invalid_params', '目标不能为空')
    if (path === '') throw new RouterError('invalid_params', '项目路径不能为空')
    if (typeof p.trusted !== 'boolean') throw new RouterError('invalid_params', '缺少信任选择')
    if (!(await readTargets(backendConfig.userData)).some((target) => target.id === targetId)) {
      throw new RouterError('not_found', '目标不存在')
    }
    const current = await readProjects(backendConfig.userData)
    let result: ReturnType<typeof upsertProjectGroup>
    try {
      result = upsertProjectGroup(current, {
        targetId, path, trusted: p.trusted, memberPaths,
        ...(typeof p.name === 'string' ? { name: p.name } : {}),
      }, createProjectId)
    } catch (error) {
      throw new RouterError('invalid_params', error instanceof Error ? error.message : String(error))
    }
    await writeProjects(backendConfig.userData, result.projects)
    return { group: result.group, members: result.members }
  }))

  router.register('projects.scanSources', async () => {
    const { userData } = backendConfig
    const [settings, projects] = await Promise.all([readAppSettings(userData), readProjects(userData)])
    return scanProjectSources(
      defaultProjectSourcePaths(settings.agents[LOCAL_TARGET.id]?.codex?.configDir),
      listProjects(projects, LOCAL_TARGET.id),
    )
  })

  router.register('projects.addLocal', (params) => withProjectMutation(async () => {
    const p = asRecord(params)
    const trusted = p.trusted
    if (typeof trusted !== 'boolean') throw new RouterError('invalid_params', '缺少信任选择')
    const items = (Array.isArray(p.projects) ? p.projects : []).map(asRecord)
    if (items.length === 0) throw new RouterError('invalid_params', '项目路径不能为空')
    let projects = await readProjects(backendConfig.userData)
    const result: Project[] = []
    for (const item of items) {
      const path = typeof item.path === 'string' ? item.path.trim() : ''
      if (!isAbsolute(path)) throw new RouterError('invalid_params', '项目路径必须是绝对路径')
      const existing = projects.find((project) => project.targetId === LOCAL_TARGET.id &&
        comparablePath(project.path) === comparablePath(path))
      if (existing) {
        result.push(existing)
        continue
      }
      // 选择期间目录可能被移走，跳过它，不影响其余项目。
      if (!await isDirectory(path)) continue
      const saved = upsertProject(projects, {
        targetId: LOCAL_TARGET.id, path, trusted,
        ...(typeof item.name === 'string' ? { name: item.name } : {}),
        ...(typeof item.lastUsedAt === 'number' ? { lastOpenedAt: item.lastUsedAt } : {}),
      }, createProjectId())
      projects = saved.projects
      result.push(saved.project)
    }
    await writeProjects(backendConfig.userData, projects)
    return result
  }))

  router.register('mobile.projects.add', (params) => withProjectMutation(async () => {
    const input = parseMobileProjectAdd(params)
    if (!input) throw new RouterError('invalid_params', '项目路径或信任选择无效')
    const { targetId, path, trusted } = input
    const { userData } = backendConfig
    if (!(await readTargets(userData)).some((target) => target.id === targetId)) throw new RouterError('not_found', '目标不存在')
    const current = await readProjects(userData)
    const existing = current.find((item) => item.targetId === targetId && comparablePath(item.path) === comparablePath(path))
    if (existing && !existing.hidden) return existing
    const { projects, project } = upsertProject(current, {
      targetId, path: existing?.path ?? path, hidden: false, trusted: existing?.trusted ?? trusted,
    }, createProjectId())
    await writeProjects(userData, projects)
    router.emit('projects.changed', { targetId })
    return project
  }))

  router.register('mobile.projects.manage', async ({ id, targetId, path, action }) => {
    if (!id || !targetId || !path || (action !== 'hide' && action !== 'remove' && action !== 'trust')) {
      throw new RouterError('invalid_params', '项目操作无效')
    }
    // 在写锁内核对用户看到的项目，避免旧列表操作到同名目录下重新添加的项目。
    const changed = action === 'remove'
      ? await removeRegisteredProject(router, id, targetId, undefined, path)
      : await withProjectMutation(async () => {
          const projects = await readProjects(backendConfig.userData)
          const project = projects.find((item) => item.id === id && item.targetId === targetId && item.path === path && !item.hidden)
          if (!project) return false
          if (action === 'trust' && project.trusted) return true
          const updated = action === 'trust' ? { ...project, trusted: true } : { ...project, hidden: true as const }
          await writeProjects(backendConfig.userData, projects.map((item) => item === project ? updated : item))
          if (action === 'trust' && updated.extraDirs) void syncTargetExtraDirs(router, targetId, [updated])
          return true
        })
    if (!changed) throw new RouterError('not_found', '电脑上找不到该项目，请刷新项目列表')
    router.emit('projects.changed', { targetId })
  })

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
