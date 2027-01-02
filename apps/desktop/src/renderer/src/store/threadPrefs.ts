import { create } from 'zustand'
import { emptyThreadPrefs, parseThreadPrefs, toggleKey, type ThreadPrefs } from '../lib/threadPrefs'
import { threadKey } from '../lib/threads'
import type { AgentKind } from '../../../shared/backendApi'

const PREFS_KEY = 'qn-thread-prefs'

type ThreadPrefsState = {
  byTarget: Record<string, ThreadPrefs>
  setPinned: (targetId: string, key: string, pinned: boolean) => void
  setProjectOrder: (targetId: string, projectId: string, order: string[]) => void
  /** 终端占位行认领到会话后，把手动顺序里的占位键换成会话键，保留拖动后的位置。 */
  replaceOrderKeys: (targetId: string, keys: ReadonlyMap<string, string>) => void
  setUnread: (targetId: string, key: string, unread: boolean) => void
  /** 用目标机的未读列表整体替换该目标的本地未读记录。 */
  replaceUnread: (targetId: string, keys: string[]) => void
  setLocalName: (targetId: string, key: string, name: string | null) => void
  setArchived: (targetId: string, agent: AgentKind, threadId: string, archived: boolean) => void
  /** 目标机无法归档时只在本机隐藏，加载列表时再尝试补写到目标机。 */
  hideLocally: (targetId: string, key: string) => void
  /** 本地归档已补写到目标机后清除。 */
  clearHidden: (targetId: string, key: string) => void
  setRevisionTurn: (targetId: string, key: string, turnId: string) => void
  /** 记录本机创建的聊天分支，侧栏据此显示分支标记。 */
  setForkedFrom: (targetId: string, key: string, parentThreadId: string) => void
  /** 记录主聊名下的侧聊，key 为主聊的 threadKey。 */
  addSideBranch: (targetId: string, key: string, branchThreadId: string) => void
  removeSideBranch: (targetId: string, key: string, branchThreadId: string) => void
  /** 记录侧聊是否已关闭，key 为侧聊自己的 threadKey。 */
  setSideClosed: (targetId: string, key: string, closed: boolean) => void
  /** 会话被移除后，清掉以它为主聊或侧聊的记录。 */
  dropSideBranches: (targetId: string, agent: AgentKind, threadId: string) => void
  /** 记录在 Agent 终端里运行过的会话；已全部记录时不写存储。 */
  markTerminal: (targetId: string, keys: readonly string[]) => void
  /** 用户选择在对话中继续终端会话后清除标记，之后按普通对话打开。 */
  unmarkTerminal: (targetId: string, key: string) => void
  /** 会话被永久删除后清掉它的所有本地偏好。 */
  forget: (targetId: string, key: string) => void
}

const read = (): Record<string, ThreadPrefs> => {
  try {
    return parseThreadPrefs(typeof localStorage === 'undefined' ? null : localStorage.getItem(PREFS_KEY))
  } catch {
    return {}
  }
}

const save = (value: Record<string, ThreadPrefs>): void => {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(value))
  } catch {
    // 存储不可用时只影响下次启动。
  }
}

export const useThreadPrefs = create<ThreadPrefsState>((set, get) => {
  const patch = (targetId: string, update: (prefs: ThreadPrefs) => ThreadPrefs): void => {
    const current = get().byTarget
    const byTarget = { ...current, [targetId]: update(current[targetId] ?? emptyThreadPrefs()) }
    set({ byTarget })
    save(byTarget)
  }

  return {
    byTarget: read(),
    setPinned: (targetId, key, pinned) =>
      patch(targetId, (prefs) => ({ ...prefs, pinned: toggleKey(prefs.pinned, key, pinned ? Date.now() : undefined) })),
    setProjectOrder: (targetId, projectId, order) =>
      patch(targetId, (prefs) => ({ ...prefs, orderByProject: { ...prefs.orderByProject, [projectId]: order } })),
    replaceOrderKeys: (targetId, keys) => {
      const current = get().byTarget[targetId]?.orderByProject
      if (!current || !Object.values(current).some((order) => order.some((key) => keys.has(key)))) return
      patch(targetId, (prefs) => ({ ...prefs, orderByProject: Object.fromEntries(Object.entries(current)
        .map(([id, order]) => [id, [...new Set(order.map((key) => keys.get(key) ?? key))]])) }))
    },
    setUnread: (targetId, key, unread) => {
      // 打开会话时会频繁调用清除，没有变化就不写存储。
      if (!unread && !get().byTarget[targetId]?.unread[key]) return
      patch(targetId, (prefs) => ({ ...prefs, unread: toggleKey(prefs.unread, key, unread ? true : undefined) }))
    },
    replaceUnread: (targetId, keys) => {
      const current = get().byTarget[targetId]?.unread ?? {}
      const same = keys.length === Object.keys(current).length && keys.every((key) => current[key])
      if (same) return
      patch(targetId, (prefs) => ({ ...prefs, unread: Object.fromEntries(keys.map((key) => [key, true as const])) }))
    },
    setLocalName: (targetId, key, name) =>
      patch(targetId, (prefs) => ({
        ...prefs,
        names: toggleKey(prefs.names, key, name?.trim() ? name.trim() : undefined),
      })),
    setArchived: (targetId, agent, threadId, archived) => {
      const key = threadKey(agent, threadId)
      patch(targetId, (prefs) => ({
        ...prefs,
        // 归档状态以目标机为准，本地只在恢复时清掉旧版遗留的隐藏标记。
        hidden: archived ? prefs.hidden : toggleKey(prefs.hidden, key, undefined),
        pinned: archived ? toggleKey(prefs.pinned, key, undefined) : prefs.pinned,
        restoredAt: toggleKey(prefs.restoredAt, key, archived ? undefined : Date.now()),
      }))
    },
    hideLocally: (targetId, key) =>
      patch(targetId, (prefs) => ({
        ...prefs,
        hidden: toggleKey(prefs.hidden, key, true),
        pinned: toggleKey(prefs.pinned, key, undefined),
      })),
    clearHidden: (targetId, key) => {
      if (!get().byTarget[targetId]?.hidden[key]) return
      patch(targetId, (prefs) => ({ ...prefs, hidden: toggleKey(prefs.hidden, key, undefined) }))
    },
    setRevisionTurn: (targetId, key, turnId) =>
      patch(targetId, (prefs) => ({ ...prefs, revisionTurns: toggleKey(prefs.revisionTurns, key, turnId) })),
    setForkedFrom: (targetId, key, parentThreadId) =>
      patch(targetId, (prefs) => ({ ...prefs, forkedFrom: toggleKey(prefs.forkedFrom ?? {}, key, parentThreadId) })),
    addSideBranch: (targetId, key, branchThreadId) => {
      const branches = get().byTarget[targetId]?.sideBranches?.[key] ?? []
      if (branches.includes(branchThreadId)) return
      patch(targetId, (prefs) => ({ ...prefs, sideBranches: { ...prefs.sideBranches, [key]: [...branches, branchThreadId] } }))
    },
    removeSideBranch: (targetId, key, branchThreadId) => {
      const branches = get().byTarget[targetId]?.sideBranches?.[key]
      if (!branches?.includes(branchThreadId)) return
      const rest = branches.filter((id) => id !== branchThreadId)
      const closedKey = key.slice(0, key.indexOf(':') + 1) + branchThreadId
      patch(targetId, (prefs) => ({
        ...prefs,
        sideBranches: toggleKey(prefs.sideBranches ?? {}, key, rest.length ? rest : undefined),
        ...(prefs.closedSides && { closedSides: toggleKey(prefs.closedSides, closedKey, undefined) }),
      }))
    },
    setSideClosed: (targetId, key, closed) => {
      if (!!get().byTarget[targetId]?.closedSides?.[key] === closed) return
      patch(targetId, (prefs) => ({ ...prefs, closedSides: toggleKey(prefs.closedSides ?? {}, key, closed ? true : undefined) }))
    },
    dropSideBranches: (targetId, agent, threadId) => {
      const current = get().byTarget[targetId]?.sideBranches
      if (!current) return
      const own = threadKey(agent, threadId)
      if (!current[own] && !Object.entries(current).some(([key, branches]) => key.startsWith(`${agent}:`) && branches.includes(threadId))) return
      const sideBranches = Object.fromEntries(Object.entries(current)
        .map(([key, branches]) => [key, key.startsWith(`${agent}:`) ? branches.filter((id) => id !== threadId) : branches] as const)
        .filter(([key, branches]) => key !== own && branches.length))
      const removed = new Set([own, ...(current[own] ?? []).map((id) => threadKey(agent, id))])
      patch(targetId, (prefs) => ({
        ...prefs, sideBranches,
        ...(prefs.closedSides && { closedSides: Object.fromEntries(Object.entries(prefs.closedSides).filter(([key]) => !removed.has(key))) }),
      }))
    },
    markTerminal: (targetId, keys) => {
      const current = get().byTarget[targetId]?.terminal ?? {}
      const added = keys.filter((key) => !current[key])
      if (!added.length) return
      patch(targetId, (prefs) => ({ ...prefs, terminal: { ...prefs.terminal, ...Object.fromEntries(added.map((key) => [key, true as const])) } }))
    },
    unmarkTerminal: (targetId, key) => {
      if (!get().byTarget[targetId]?.terminal?.[key]) return
      patch(targetId, (prefs) => ({ ...prefs, terminal: toggleKey(prefs.terminal ?? {}, key, undefined) }))
    },
    forget: (targetId, key) =>
      patch(targetId, (prefs) => ({
        pinned: toggleKey(prefs.pinned, key, undefined),
        unread: toggleKey(prefs.unread, key, undefined),
        names: toggleKey(prefs.names, key, undefined),
        hidden: toggleKey(prefs.hidden, key, undefined),
        restoredAt: toggleKey(prefs.restoredAt, key, undefined),
        revisionTurns: toggleKey(prefs.revisionTurns, key, undefined),
        ...(prefs.forkedFrom && { forkedFrom: toggleKey(prefs.forkedFrom, key, undefined) }),
        ...(prefs.sideBranches && { sideBranches: toggleKey(prefs.sideBranches, key, undefined) }),
        ...(prefs.closedSides && { closedSides: toggleKey(prefs.closedSides, key, undefined) }),
        ...(prefs.terminal && { terminal: toggleKey(prefs.terminal, key, undefined) }),
        ...(prefs.orderByProject && { orderByProject: Object.fromEntries(Object.entries(prefs.orderByProject)
          .map(([id, order]) => [id, order.filter((entry) => entry !== key)] as const)
          .filter(([, order]) => order.length)) }),
      })),
  }
})
