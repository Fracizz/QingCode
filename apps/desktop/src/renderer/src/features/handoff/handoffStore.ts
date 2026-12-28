import { create } from 'zustand'
import type { AgentKind, Project } from '../../../../shared/backendApi'

export type HandoffRequest = { project: Project; agent: AgentKind; threadId: string; title: string; termId?: string }
export type HandoffDraft = { text: string; file: { name: string; path: string; size: number } }

/** 迁移对话框放在应用顶层：会话行随列表刷新卸载时，进行中的迁移不受影响。 */
export const useHandoff = create<{
  request: HandoffRequest | null
  /** 等待新对话输入框领取的预填内容，键同 composerDraftKey。 */
  drafts: Record<string, HandoffDraft>
}>(() => ({ request: null, drafts: {} }))

export function requestHandoff(request: HandoffRequest): void {
  useHandoff.setState((state) => state.request ? state : { request })
}

export function offerHandoffDraft(key: string, draft: HandoffDraft): void {
  useHandoff.setState(({ drafts }) => ({ drafts: { ...drafts, [key]: draft } }))
}

export function takeHandoffDraft(key: string): HandoffDraft | undefined {
  const { [key]: draft, ...drafts } = useHandoff.getState().drafts
  if (draft) useHandoff.setState({ drafts })
  return draft
}
