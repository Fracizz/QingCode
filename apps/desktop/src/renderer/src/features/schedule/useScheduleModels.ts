import { useEffect } from 'react'
import type { AgentKind } from '@qn/protocol'
import { sessionKey } from '../../lib/agents'
import type { ModelOption } from '../../lib/models'
import { useCodex } from '../../store/codex'
import { useModels } from '../../store/models'

export type ScheduleModels = { models: ModelOption[]; loading: boolean }

/**
 * 定时任务编辑器里的模型表。目标连上时各 Agent 通常已经探测过，列表已在缓存里；
 * 没有缓存时按用户已选的 Agent 打开一次会话再读取，失败就只保留「跟随 Agent 配置」。
 */
export function useScheduleModels(targetId: string, agent: AgentKind): ScheduleModels {
  const key = targetId ? sessionKey(targetId, agent) : ''
  const list = useModels((state) => key ? state.lists[key] : undefined)

  useEffect(() => {
    if (!targetId || list?.models.length || list?.loading) return
    let active = true
    void (async () => {
      const opened = await useCodex.getState().ensureOpen(targetId, agent).catch(() => false)
      const session = useCodex.getState().sessions[sessionKey(targetId, agent)]
      if (!active || !opened || !session?.opened) return
      await useModels.getState().load(targetId, agent, session.rpc).catch(() => undefined)
    })()
    return () => { active = false }
  }, [agent, targetId, list?.models.length, list?.loading])

  return { models: list?.models ?? [], loading: list?.loading ?? false }
}

/** 已保存的模型 id 在目标上不存在时也要能显示，避免编辑时被悄悄换成别的模型。 */
export function modelOptionsFor(models: readonly ModelOption[], saved: string | null): ModelOption[] {
  const visible = models.filter((model) => !model.hidden || model.model === saved)
  return visible
}
