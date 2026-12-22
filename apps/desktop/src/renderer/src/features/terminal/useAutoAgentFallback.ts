import { useEffect } from 'react'
import { agentLabel, t } from '@qn/codex-client'
import { useCodex } from '../../store/codex'
import { startConversation } from './agentConversation'
import { useAutoAgent } from './autoAgent'

/**
 * 自动选中的 Agent 启动失败时，换到下一个已就绪的 Agent 重新开始对话。
 * 用户已经输入内容、手动选了 Agent 或去了别处时不再切换；没有其他可用 Agent 时留在草稿页显示原错误。
 */
export function useAutoAgentFallback(visible: boolean, empty: boolean): void {
  const request = useAutoAgent((state) => state.request)
  const stale = useCodex((state) => !!request && (state.currentTargetId !== request.targetId || state.currentCwd !== request.cwd
    || !!state.currentThreadId || !!state.openingThread || state.draftAgentExplicit || state.sending))
  const next = useCodex((state) => {
    if (!request) return null
    const statuses = state.agents[request.targetId]
    const failed = statuses?.[request.agent]?.state
    if (failed !== 'error' && failed !== 'unavailable') return null
    const agent = state.defaultAgentFor(request.targetId)
    return agent !== request.agent && statuses?.[agent]?.state === 'ready' ? agent : null
  })
  useEffect(() => {
    // 点击新建时布局转场可能还没提交，等草稿页显示出来再判断。
    if (!request || !visible) return
    if (stale || !empty) return useAutoAgent.setState({ request: null })
    if (!next) return
    startConversation({ targetId: request.targetId, cwd: request.cwd })
    useCodex.setState({ notice: t('{agent} 启动失败，已自动改用 {next}', { agent: agentLabel(request.agent), next: agentLabel(next) }) })
  }, [request, visible, empty, stale, next])
}
