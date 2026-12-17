// 终端聊天与主聊天共用 Claude 的新会话模型偏好：新建终端按偏好传官方启动参数，终端里切换后写回偏好。
import { createTerminalModelTracker, terminalLaunchModel, type TerminalChatState, type TerminalLaunchModel } from '@qn/codex-client'
import { useEffect, useRef } from 'react'
import { sessionKey } from '../../lib/agents'
import type { ModelPrefs } from '../../lib/models'
import { prefsFor, useModels } from '../../store/models'
import { useSetting, useSettings } from '../settings/settingsStore'

export { terminalLaunchModel, type TerminalLaunchModel } from '@qn/codex-client'

/** 当前目标上新建 Claude 终端会话应使用的模型与强度。 */
export function terminalNewSessionModel(targetId: string): TerminalLaunchModel {
  const state = useModels.getState()
  return terminalLaunchModel(prefsFor(state, targetId, 'claude', null), state.lists[sessionKey(targetId, 'claude')]?.models ?? [],
    useSettings.getState().settings.general.hiddenModels?.claude)
}

/** 预热声明随偏好变化重新计算时用作订阅键。 */
export function useTerminalModelKey(targetId: string | null): string {
  const hidden = useSetting((settings) => settings.general.hiddenModels?.claude)
  return useModels((state) => JSON.stringify([state.prefs.claude, state.draftPrefs.claude,
    targetId ? state.lists[sessionKey(targetId, 'claude')]?.models.length ?? 0 : 0, hidden ?? []]))
}

/** 终端里确认提交的模型或强度切换，与主聊天发送后一样成为新会话的默认选择。
 * 以新会话实际生效的选择为底；欢迎页草稿里的选择会盖过默认值，需一并更新，否则下次新建仍沿用旧草稿。 */
export function rememberTerminalModel(targetId: string, sessionId: string, patch: Partial<Pick<ModelPrefs, 'model' | 'effort'>>): void {
  const state = useModels.getState()
  const base = prefsFor(state, targetId, 'claude', null)
  state.markThreadSent(targetId, 'claude', sessionId, { model: base.model, effort: base.effort, serviceTier: null, ...patch })
  if (state.draftPrefs.claude) useModels.getState().setPrefs('claude', patch)
}

/** 会话内 CLI 回报的模型或强度变了（模型选择器、/model、/effort 或终端原生面板），记为新会话默认。打开旧会话读到的初始配置不改偏好。 */
export function useRememberTerminalModel(enabled: boolean, targetId: string, sessionId: string,
  state: Pick<TerminalChatState, 'model' | 'effort' | 'launchModel' | 'modelSwitched'> | null): void {
  const { model, effort, launchModel, modelSwitched: switched } = state ?? {}
  const models = useModels((state) => state.lists[sessionKey(targetId, 'claude')]?.models)
  const tracker = useRef<ReturnType<typeof createTerminalModelTracker> | null>(null)
  useEffect(() => { tracker.current = null }, [targetId, sessionId])
  useEffect(() => {
    if (!enabled) return
    tracker.current ??= createTerminalModelTracker()
    const patch = tracker.current({ model, effort, launchModel, switched }, models ?? [])
    if (patch) rememberTerminalModel(targetId, sessionId, patch)
  }, [enabled, targetId, sessionId, model, effort, launchModel, switched, models])
}
