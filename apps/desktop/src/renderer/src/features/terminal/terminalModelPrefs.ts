// 终端聊天与主聊天共用 Claude 的新会话模型偏好：新建终端按偏好传官方启动参数，终端里切换后写回偏好。
import { isTerminalModelId, TERMINAL_EFFORT_LEVELS } from '@qn/protocol'
import { modelOverridesFor } from '@qn/codex-client'
import { sessionKey } from '../../lib/agents'
import { EMPTY_PREFS, type ModelOption, type ModelPrefs } from '../../lib/models'
import { prefsFor, useModels } from '../../store/models'

export type TerminalLaunchModel = { model?: string; effort?: string }

/** 与主聊天新会话相同的覆盖规则：未选择的项不传，交给 CLI 自身配置；列表未加载时按偏好原样传。 */
export function terminalLaunchModel(prefs: ModelPrefs, models: readonly ModelOption[]): TerminalLaunchModel {
  const overrides = models.length ? modelOverridesFor('claude', models, prefs) : { model: prefs.model, effort: prefs.effort }
  // default 是“交给 Claude 选择”的别名，等同于不指定。
  const model = overrides.model && overrides.model !== 'default' && isTerminalModelId(overrides.model) ? overrides.model : undefined
  const effort = overrides.effort && TERMINAL_EFFORT_LEVELS.includes(overrides.effort) ? overrides.effort : undefined
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

/** 当前目标上新建 Claude 终端会话应使用的模型与强度。 */
export function terminalNewSessionModel(targetId: string): TerminalLaunchModel {
  const state = useModels.getState()
  return terminalLaunchModel(prefsFor(state, targetId, 'claude', null), state.lists[sessionKey(targetId, 'claude')]?.models ?? [])
}

/** 预热声明随偏好变化重新计算时用作订阅键。 */
export function useTerminalModelKey(targetId: string | null): string {
  return useModels((state) => JSON.stringify([state.prefs.claude, state.draftPrefs.claude,
    targetId ? state.lists[sessionKey(targetId, 'claude')]?.models.length ?? 0 : 0]))
}

/** 终端里确认提交的模型或强度切换，与主聊天发送后一样成为新会话的默认选择。
 * 以新会话实际生效的选择为底；欢迎页草稿里的选择会盖过默认值，需一并更新，否则下次新建仍沿用旧草稿。 */
export function rememberTerminalModel(targetId: string, sessionId: string, patch: Partial<Pick<ModelPrefs, 'model' | 'effort'>>): void {
  const state = useModels.getState()
  const base = prefsFor(state, targetId, 'claude', null)
  state.markThreadSent(targetId, 'claude', sessionId, { model: base.model, effort: base.effort, serviceTier: null, ...patch })
  if (state.draftPrefs.claude) useModels.getState().setPrefs('claude', patch)
}
