import { LOCAL_TARGET, type Project, type Target } from '../../shared/backendApi'
import type { ConfigOverview } from '../../shared/configTransfer'
import { comparablePath } from '../projectStore'
import { configSections, type ConfigFile, type ConfigTarget } from './configFile'

// 文件中的连接、项目与这台电脑已有记录的对应关系；预览与导入共用，保证所见即所得。

const projectPathKey = (targetId: string, path: string): string => `${targetId}\0${comparablePath(path)}`

/** 直连以证书指纹识别服务端，SSH 以登录地址识别。 */
export function connectionKey(target: ConfigTarget): string {
  const host = target.host.toLowerCase()
  return target.kind === 'ssh'
    ? `ssh\0${host}\0${target.port}\0${target.username}`
    : `direct\0${host}\0${target.port}\0${target.fingerprint}`
}

/** 先按 id 对应（同一台电脑恢复备份），再按地址对应（另一台电脑已添加过同一主机）。一条已有记录只对应一次。 */
export function matchTargets(incoming: readonly ConfigTarget[], current: readonly Target[]): Map<string, ConfigTarget> {
  const matched = new Map<string, ConfigTarget>()
  const free = new Map(current.flatMap((target) => target.kind === 'local' ? [] : [[target.id, target] as const]))
  for (const target of incoming) {
    const same = free.get(target.id)
    if (same?.kind !== target.kind) continue
    matched.set(target.id, same)
    free.delete(same.id)
  }
  for (const target of incoming) {
    if (matched.has(target.id)) continue
    const same = [...free.values()].find((item) => connectionKey(item) === connectionKey(target))
    if (!same) continue
    matched.set(target.id, same)
    free.delete(same.id)
  }
  return matched
}

export function findProject(projects: readonly Project[], targetId: string, path: string): Project | undefined {
  const key = projectPathKey(targetId, path)
  return projects.find((project) => projectPathKey(project.targetId, project.path) === key)
}

/** 列出配置明细供界面核对，不含任何密码。文件没有附带连接时，项目按已有连接的 id 对应。 */
export function describeConfig(
  config: ConfigFile,
  current: { targets: readonly Target[]; projects: readonly Project[] },
  secrets = config.secrets?.count ?? 0,
): ConfigOverview {
  const targets = config.connections?.targets ?? []
  const matched = matchTargets(targets, current.targets)
  const resolve = (id: string): string | undefined => id === LOCAL_TARGET.id ? id
    : matched.get(id)?.id ?? (targets.some((target) => target.id === id) ? undefined : id)
  const { mobile } = config
  return {
    exportedAt: config.exportedAt,
    appVersion: config.appVersion,
    platform: config.platform,
    computer: config.computer,
    sections: configSections(config),
    connections: targets.map((target) => ({
      id: target.id,
      kind: target.kind,
      name: target.name,
      ...(target.note ? { note: target.note } : {}),
      address: `${target.kind === 'ssh' ? `${target.username}@` : ''}${target.host}:${target.port}`,
      ...(target.kind === 'ssh' ? { auth: target.auth.kind } : {}),
      ...(target.kind === 'ssh' && target.auth.kind === 'key' ? { keyPath: target.auth.keyPath } : {}),
      exists: matched.has(target.id),
    })),
    hostKeys: Object.keys(config.connections?.hostKeys ?? {}).length,
    projects: (config.projects ?? []).map((project) => {
      const targetId = resolve(project.targetId)
      return {
        id: project.id,
        name: project.name,
        path: project.path,
        targetId: project.targetId,
        trusted: project.trusted,
        hidden: project.hidden === true,
        group: project.group === true,
        extraDirs: project.extraDirs?.length ?? 0,
        exists: targetId !== undefined && findProject(current.projects, targetId, project.path) !== undefined,
      }
    }),
    ...(mobile ? {
      mobile: {
        enabled: mobile.settings.enabled,
        terminalEnabled: mobile.settings.terminalEnabled === true,
        ...(mobile.settings.webOrigin ? { webOrigin: mobile.settings.webOrigin } : {}),
        webHttpEnabled: mobile.settings.webHttpEnabled === true,
        port: mobile.settings.port,
        publicAddresses: mobile.settings.publicAddresses,
        ...(mobile.fingerprint ? { fingerprint: mobile.fingerprint } : {}),
        devices: mobile.devices,
        ...(mobile.hub ? { hub: mobile.hub } : {}),
      },
    } : {}),
    agentTargets: Object.keys(config.settings?.agents ?? {}).length,
    preferences: Object.keys(config.preferences ?? {}).length,
    usageReports: Object.values(config.usage ?? {}).reduce((sum, reports) => sum + Object.keys(reports).length, 0),
    secrets,
  }
}
