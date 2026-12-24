import { listSkills, type CodexRpcLike } from '@qn/codex-client'
import { create } from 'zustand'
import { sessionKey } from './agents'
import type { AgentKind } from './types'

export type SkillItem = { name: string; description: string; scope?: string; path: string }
type SkillList = { rpc: CodexRpcLike; revision: number; items?: SkillItem[]; pending?: Promise<void> }

type SkillsState = {
  /** 同一配对电脑和会话通道内按目标、Agent 和 cwd 复用技能。 */
  lists: Record<string, SkillList>
  load: (key: string, cwd: string | null, rpc: CodexRpcLike, force?: boolean) => Promise<void>
  invalidate: (rpc?: CodexRpcLike) => void
}

export function skillsKey(desktopId: string, fingerprint: string, targetId: string, agent: AgentKind, cwd: string | null): string {
  return JSON.stringify([desktopId, fingerprint, sessionKey(targetId, agent), cwd])
}

/** 与电脑版同一份 skills/list：Codex 原生支持，Claude 由桥列出，pi 由桥向运行中的会话进程查询。 */
export const useSkills = create<SkillsState>((set, get) => ({
  lists: {},

  load: (key, cwd, rpc, force = false) => {
    const cached = get().lists[key]
    const current = cached?.rpc === rpc ? cached : undefined
    if (!force && (current?.pending || current?.items)) return current.pending ?? Promise.resolve()
    // 强制读取用于会话就绪、轮次结束和显式刷新，较早的查询可能尚未看到可用进程。
    const reading: SkillList = { rpc, revision: current?.revision ?? 0, items: current?.items }
    const finish = (items?: SkillItem[]) => set((state) => state.lists[key] === reading
      ? { lists: { ...state.lists, [key]: { rpc, revision: reading.revision, items } } } : state)
    reading.pending = listSkills(rpc, cwd, force).then((skills) => {
      finish(skills.map((skill) => ({
        name: skill.name,
        description: skill.interface?.shortDescription || skill.shortDescription || skill.description || '',
        scope: skill.scope,
        path: skill.path,
      })))
    }).catch(() => {
      // 暂时失败可重查，旧版不支持时仍正常使用内置命令。
      finish(reading.items)
    })
    set((state) => ({ lists: { ...state.lists, [key]: reading } }))
    return reading.pending
  },

  invalidate: (rpc) => set((state) => {
    if (!rpc) return Object.keys(state.lists).length ? { lists: {} } : state
    const entries = Object.entries(state.lists).filter(([, entry]) => entry.rpc === rpc && (entry.pending || entry.items))
    if (!entries.length) return state
    const lists = { ...state.lists }
    for (const [key, entry] of entries) lists[key] = { rpc, revision: entry.revision + 1 }
    return { lists }
  }),
}))

/** 斜杠后的查询词按名称和说明过滤技能；名称前缀命中的排前面。 */
export function matchingSkills(skills: readonly SkillItem[], query: string): SkillItem[] {
  const q = query.toLowerCase()
  const matches = skills.filter((skill) => skill.name.toLowerCase().includes(q) || skill.description.toLowerCase().includes(q))
  return q ? matches.sort((a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q))) : matches
}
