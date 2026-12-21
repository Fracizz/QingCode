import type { AgentKind } from '@qn/protocol'
import { create } from 'zustand'

/** 用户点了新建对话、由“自动”选中的 Agent。只有这样进入的草稿才会顺延，单纯打开项目不会自行启动终端。 */
export const useAutoAgent = create<{ request: { targetId: string; cwd: string; agent: AgentKind } | null }>(() => ({ request: null }))
