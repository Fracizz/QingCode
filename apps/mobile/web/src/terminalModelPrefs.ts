// 手机终端聊天里确认的模型或强度切换，与主聊天发送后一样成为该电脑上 Claude 新会话的默认（规则见 @qn/codex-client）。
import { createTerminalModelTracker, type TerminalChatState } from '@qn/codex-client'
import { useEffect, useRef } from 'react'
import { sessionKey } from './agents'
import { useApp } from './store'

/** 会话内 CLI 回报的模型或强度变了就写回默认；打开旧会话读到的初始配置只作基准。 */
export function useRememberTerminalModel(desktopId: string, targetId: string, sessionId: string,
  state: Pick<TerminalChatState, 'model' | 'effort' | 'launchModel' | 'modelSwitched'> | null): void {
  const { model, effort, launchModel, modelSwitched: switched } = state ?? {}
  const models = useApp((state) => state.models[sessionKey(targetId, 'claude')]?.models)
  const tracker = useRef<ReturnType<typeof createTerminalModelTracker> | null>(null)
  useEffect(() => { tracker.current = null }, [desktopId, targetId, sessionId])
  useEffect(() => {
    tracker.current ??= createTerminalModelTracker()
    const patch = tracker.current({ model, effort, launchModel, switched }, models ?? [])
    if (patch) useApp.getState().rememberTerminalModel(desktopId, targetId, patch)
  }, [desktopId, targetId, sessionId, model, effort, launchModel, switched, models])
}
