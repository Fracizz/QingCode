// 下发给节点的设置：只含手机网关需要的字段，连接 id 改写为 local，不带其他连接的数据。
import type { AppSettings } from '../../shared/backendApi'

export function nodePrefs(settings: AppSettings, targetId: string, terminalEnabled: boolean): Record<string, unknown> {
  const own = <T>(record: Partial<Record<string, T>> | undefined): Record<string, T> => {
    const value = record?.[targetId]
    return value === undefined ? {} : { local: value }
  }
  const { globalAccessModes, hiddenModels } = settings.general
  return {
    // 手机终端开关沿用这台电脑「我的设备」页的设置。
    terminalEnabled,
    general: { globalAccessModes, ...(hiddenModels ? { hiddenModels } : {}) },
    agents: own(settings.agents),
    defaultAgents: own(settings.defaultAgents),
    agentPresets: own(settings.agentPresets),
    terminalPrewarm: own(settings.terminalPrewarm),
    terminalHibernate: own(settings.terminalHibernate),
    ...(settings.terminalShortcuts ? { terminalShortcuts: settings.terminalShortcuts } : {}),
  }
}
