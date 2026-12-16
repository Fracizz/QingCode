import { randomUUID } from 'node:crypto'
import type { AgentPreset } from '@qn/codex-client'
import {
  LOCAL_TARGET, type AgentPrefs, type AppSettings, type MobileSettings, type Project, type SettingsAgentKind, type Target,
} from '../../shared/backendApi'
import type {
  ConfigConflict, ConfigImportParams, ConfigImportResult, ConfigIssue, ConfigSection,
} from '../../shared/configTransfer'
import { withKnownHostsMutation, type KnownHosts } from '../hostKeys'
import { isDirectory } from '../projectSources'
import { createProjectId, readProjects, writeProjects } from '../projectStore'
import { readImportedUsageReports, writeImportedUsageReports } from '../registerUsageReports'
import { RouterError } from '../router'
import { withProjectMutation } from '../scheduleProjects'
import { updateSecret } from '../secretStore'
import { sanitizeAppSettings } from '../settings/appSettings'
import { createTargetId, withTargetMutation } from '../targetStore'
import { decryptSecrets, parseConfigFile, type ConfigSecrets, type ConfigTarget } from './configFile'
import type { ConfigTransferDeps } from './exportConfig'
import { connectionKey, findProject, matchTargets } from './matchConfig'

export type ConfigImportDeps = ConfigTransferDeps & {
  /** 与 settings.save 共用写入队列和变更通知 */
  updateSettings: (update: (current: AppSettings) => AppSettings) => Promise<unknown>
  /** 项目写入后通知界面，并向已连接的目标同步附加目录 */
  onProjectsChanged: (projects: readonly Project[], targetIds: ReadonlySet<string>) => void
}

const TARGET_ID = /^(?:ssh|direct|legacy)-[\w.-]{1,200}$/

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

type PlannedTarget = { source: ConfigTarget; target: ConfigTarget; state: 'added' | 'updated' | 'kept' }

/** 连接 id 同时是密码库的键，不符合本应用生成规则或已被占用时换新，避免覆盖其他记录。 */
function planTargets(
  incoming: readonly ConfigTarget[], current: readonly Target[], conflict: ConfigConflict, keepTrust: boolean,
): PlannedTarget[] {
  const matched = matchTargets(incoming, current)
  const used = new Set(current.map(({ id }) => id))
  return incoming.map((source): PlannedTarget => {
    const existing = matched.get(source.id)
    if (existing) {
      if (conflict === 'skip') return { source, target: existing, state: 'kept' }
      // 启用状态要经 target.setEnabled 断开连接，直连加速属于这台电脑，两者都沿用现有值。
      if (source.kind === 'direct') return { source, target: { ...source, id: existing.id, enabled: existing.enabled }, state: 'updated' }
      const { agentProjects, ...rest } = source
      const previous = existing.kind === 'ssh' ? existing : undefined
      const access = keepTrust ? agentProjects : previous?.agentProjects
      return {
        source, state: 'updated',
        target: {
          ...rest, id: existing.id, enabled: existing.enabled,
          ...(previous?.direct ? { direct: previous.direct } : {}),
          ...(access ? { agentProjects: access } : {}),
        },
      }
    }
    const fresh = source.kind === 'ssh' ? createTargetId() : `direct-${randomUUID()}`
    const id = TARGET_ID.test(source.id) && !used.has(source.id) ? source.id : fresh
    used.add(id)
    if (source.kind === 'direct' || keepTrust) return { source, target: { ...source, id }, state: 'added' }
    const { agentProjects: _agentProjects, ...rest } = source
    return { source, target: { ...rest, id }, state: 'added' }
  })
}

/** 按 id 对照表换算以目标为键的设置；文件里对应不上的目标直接丢弃。 */
function remap<T>(record: Readonly<Record<string, T>> | undefined, ids: ReadonlyMap<string, string>): Record<string, T> {
  const result: Record<string, T> = Object.create(null)
  for (const [id, value] of Object.entries(record ?? {})) {
    const next = ids.get(id)
    if (next) result[next] = value
  }
  return result
}

/** 程序路径、配置目录和访问模式会改变 Agent 的运行权限，只有用户选择沿用时才从文件写入。 */
export function mergeImportedSettings(
  current: AppSettings, incoming: AppSettings, ids: ReadonlyMap<string, string>, keepTrust: boolean,
): AppSettings {
  const agents = remap(incoming.agents, ids)
  const presets = remap<AgentPreset[]>(incoming.agentPresets, ids)
  if (!keepTrust) {
    for (const [targetId, prefs] of Object.entries(agents)) {
      const next: Partial<Record<SettingsAgentKind, AgentPrefs>> = {}
      for (const [agent, item] of Object.entries(prefs) as Array<[SettingsAgentKind, AgentPrefs]>) {
        const previous = current.agents[targetId]?.[agent]
        next[agent] = { ...item, path: previous?.path, configDir: previous?.configDir }
      }
      agents[targetId] = next
    }
    for (const [targetId, items] of Object.entries(presets)) {
      presets[targetId] = items.map((item) => ({ ...item, accessMode: 'default' }))
    }
  }
  return sanitizeAppSettings({
    general: {
      ...incoming.general,
      ...(keepTrust ? {} : { globalAccessModes: current.general.globalAccessModes }),
    },
    agents: { ...current.agents, ...agents },
    defaultAgents: { ...current.defaultAgents, ...remap(incoming.defaultAgents, ids) },
    agentPresets: { ...current.agentPresets, ...presets },
    terminalPrewarm: { ...current.terminalPrewarm, ...remap(incoming.terminalPrewarm, ids) },
    terminalHibernate: { ...current.terminalHibernate, ...remap(incoming.terminalHibernate, ids) },
    terminalShortcuts: incoming.terminalShortcuts,
  })
}

type ProjectPlan = {
  projects: Project[]
  count: ConfigImportResult['projects']
  ids: Map<string, string>
  changed: Set<string>
  issues: ConfigIssue[]
}

async function planProjects(
  incoming: readonly Project[], current: readonly Project[], targetIds: ReadonlyMap<string, string>,
  conflict: ConfigConflict, keepTrust: boolean,
): Promise<ProjectPlan> {
  const projects = [...current]
  const used = new Set(current.map(({ id }) => id))
  const ids = new Map<string, string>()
  // 写入的项目 → 文件里记录的所属项目组，全部落位后再换算。
  const groups = new Map<string, string | undefined>()
  const changed = new Set<string>()
  const issues: ConfigIssue[] = []
  const count = { added: 0, updated: 0, kept: 0 }
  for (const source of incoming) {
    const targetId = targetIds.get(source.targetId)
    if (!targetId) {
      issues.push({ kind: 'projects', name: source.name, reason: '所属连接不存在，请同时导入连接' })
      continue
    }
    const existing = findProject(projects, targetId, source.path)
    if (existing) {
      ids.set(source.id, existing.id)
      // 同一文件里仅大小写不同的重复路径只写一次。
      if (conflict === 'skip' || groups.has(existing.id)) {
        count.kept++
        continue
      }
      const { hidden: _hidden, ...rest } = existing
      projects[projects.indexOf(existing)] = {
        ...rest,
        name: source.name,
        lastOpenedAt: Math.max(existing.lastOpenedAt, source.lastOpenedAt),
        // 撤销信任需要先停用目标机上的定时任务，导入只会补上信任，不会撤销。
        trusted: existing.trusted || (keepTrust && source.trusted),
        ...(source.hidden ? { hidden: true } : {}),
        ...(source.group ? { group: true as const } : {}),
        ...(source.extraDirs ? { extraDirs: source.extraDirs } : {}),
      }
      groups.set(existing.id, source.groupId)
      changed.add(targetId)
      count.updated++
      continue
    }
    if (targetId === LOCAL_TARGET.id && !await isDirectory(source.path)) {
      issues.push({ kind: 'projects', name: source.path, reason: '这台电脑上没有此目录' })
      continue
    }
    const id = used.has(source.id) ? createProjectId() : source.id
    used.add(id)
    ids.set(source.id, id)
    const { groupId, ...rest } = source
    projects.push({ ...rest, id, targetId, trusted: keepTrust && source.trusted })
    groups.set(id, groupId)
    changed.add(targetId)
    count.added++
  }
  return {
    // 不成立的归属由 normalizeProjects 在写入时丢弃。
    projects: projects.map((project) => {
      const groupId = ids.get(groups.get(project.id) ?? '')
      return groupId ? { ...project, groupId } : project
    }),
    count, ids, changed, issues,
  }
}

/**
 * 先完成格式校验和解密再写入，口令错误时不改动任何数据。连接写入失败会中止；
 * 之后各部分互相独立，失败的记入 skipped，其余照常导入。重复导入同一文件不会产生重复记录。
 */
export async function importConfig(deps: ConfigImportDeps, params: ConfigImportParams): Promise<ConfigImportResult> {
  const { userData, cipher } = deps
  const { conflict, keepTrust } = params
  const { config, binding } = parseConfigFile(params.text)
  const has = (section: ConfigSection) => params.sections.includes(section) && config[section] !== undefined
  if (!params.sections.some(has)) throw new RouterError('invalid_params', '请至少选择一项要导入的内容')
  const secrets: ConfigSecrets = params.password !== undefined && config.secrets
    ? await decryptSecrets(config.secrets, params.password, binding)
    : { targets: {} }

  const skipped: ConfigIssue[] = []
  const result: ConfigImportResult = {
    connections: { added: 0, updated: 0, kept: 0 },
    projects: { added: 0, updated: 0, kept: 0 },
    usage: { added: 0, updated: 0, kept: 0 },
    hostKeys: 0,
    secrets: 0,
    applied: [],
    skipped,
    targetIds: {},
    projectIds: {},
  }
  const attempt = async (kind: ConfigIssue['kind'], name: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run()
    } catch (error) {
      skipped.push({ kind, name, reason: errorText(error) })
    }
  }
  const targetIds = new Map<string, string>([[LOCAL_TARGET.id, LOCAL_TARGET.id]])
  const incoming = config.connections?.targets ?? []
  const targetName = (id: string): string => incoming.find((target) => target.id === id)?.name ?? id

  await withProjectMutation(async () => {
    const planned = await withTargetMutation(userData, async (current, write) => {
      // 文件没有附带的连接按 id 对应已有连接，供项目和设置引用。
      for (const { id } of current) if (!incoming.some((target) => target.id === id)) targetIds.set(id, id)
      if (!has('connections')) {
        for (const [id, target] of matchTargets(incoming, current)) targetIds.set(id, target.id)
        return []
      }
      const plan = planTargets(incoming, current, conflict, keepTrust)
      const updated = new Map(plan.filter(({ state }) => state === 'updated').map(({ target }) => [target.id, target]))
      const added = plan.filter(({ state }) => state === 'added').map(({ target }) => target)
      if (updated.size > 0 || added.length > 0) {
        await write([...current.map((target) => updated.get(target.id) ?? target), ...added])
      }
      for (const { source, target, state } of plan) {
        targetIds.set(source.id, target.id)
        result.connections[state]++
      }
      return plan
    })

    for (const { source, target, state } of planned) {
      const secret = secrets.targets[source.id]
      if (!secret) continue
      await attempt('secret', target.name, async () => {
        let saved = false
        await updateSecret(target.id, (existing) => {
          // 保留现有连接时，只为同一地址补上缺少的密码。
          if (state === 'kept' && (existing || connectionKey(source) !== connectionKey(target))) return existing
          saved = true
          return { ...existing, ...secret }
        }, { userData, cipher, replaceUnreadable: state !== 'kept' })
        if (saved) result.secrets++
      })
    }

    if (has('connections')) {
      await attempt('hostKey', '主机指纹', () => withKnownHostsMutation(userData, async (current, write) => {
        const next: KnownHosts = { ...current }
        let added = 0
        for (const [host, fingerprint] of Object.entries(config.connections?.hostKeys ?? {})) {
          if (!Object.hasOwn(next, host)) {
            next[host] = fingerprint
            added++
          } else if (next[host] !== fingerprint) {
            // 指纹变化必须在连接时由用户核对，任何导入方式都不覆盖。
            skipped.push({ kind: 'hostKey', name: host, reason: '指纹与已保存的不同，已保留现有指纹' })
          }
        }
        if (added > 0) await write(next)
        result.hostKeys = added
      }))
    }

    if (has('projects')) {
      await attempt('projects', '项目列表', async () => {
        const plan = await planProjects(config.projects ?? [], await readProjects(userData), targetIds, conflict, keepTrust)
        if (plan.changed.size > 0) await writeProjects(userData, plan.projects)
        skipped.push(...plan.issues)
        result.projects = plan.count
        result.projectIds = Object.fromEntries(plan.ids)
        if (plan.changed.size > 0) deps.onProjectsChanged(await readProjects(userData), plan.changed)
      })
    }
  })
  result.targetIds = Object.fromEntries(targetIds)

  const { settings, usage, mobile } = config
  if (has('settings') && settings) {
    await attempt('settings', '应用设置', async () => {
      await deps.updateSettings((current) => mergeImportedSettings(current, settings, targetIds, keepTrust))
      result.applied.push('settings')
    })
  }
  if (has('usage') && usage) {
    for (const [sourceId, reports] of Object.entries(usage)) {
      const targetId = targetIds.get(sourceId)
      if (!targetId) {
        skipped.push({ kind: 'usage', name: targetName(sourceId), reason: '所属连接不存在，请同时导入连接' })
        continue
      }
      await attempt('usage', targetName(sourceId), () => withTargetMutation(userData, async () => {
        const existing = await readImportedUsageReports(userData, targetId)
        await writeImportedUsageReports(userData, targetId,
          conflict === 'replace' ? { ...existing, ...reports } : { ...reports, ...existing })
        for (const agent of Object.keys(reports) as SettingsAgentKind[]) {
          result.usage[!existing[agent] ? 'added' : conflict === 'replace' ? 'updated' : 'kept']++
        }
      }))
    }
  }
  if (has('mobile') && mobile) {
    await attempt('mobile', '移动端访问', async () => {
      const { pairingPassword } = secrets
      const saved = await deps.invoke('mobile.saveSettings', {
        enabled: mobile.settings.enabled,
        terminalEnabled: mobile.settings.terminalEnabled === true,
        webOrigin: mobile.settings.webOrigin ?? '',
        webHttpEnabled: mobile.settings.webHttpEnabled === true,
        port: mobile.settings.port,
        publicAddresses: mobile.settings.publicAddresses,
        ...(pairingPassword ? { password: pairingPassword } : {}),
      }) as MobileSettings
      result.applied.push('mobile')
      if (pairingPassword) result.secrets++
      // 设置已保存但网关没能启动，例如端口被占用或缺少配对密码。
      if (saved.enabled && !saved.running && saved.error) skipped.push({ kind: 'mobile', name: '移动端访问', reason: saved.error })
    })
  }
  if (has('preferences')) result.preferences = config.preferences
  return result
}
