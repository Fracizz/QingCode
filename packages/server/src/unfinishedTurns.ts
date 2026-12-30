import fs from 'node:fs'
import path from 'node:path'
import { isAgentKind, UNFINISHED_TURN_MESSAGE, type AgentKind } from '@qn/protocol'
import { isRecord } from './agentV2'

// 记录进行中的轮次。daemon 或 Agent 意外退出后，Claude 与 pi 的历史里没有"未完成"标记，
// 会被当成已完成；据此把那一轮标为中断，由用户决定是否继续，不自动重跑（命令可能已执行过一半）。

const FILE_NAME = 'unfinished-turns.json'
const MAX_TURNS = 200
/** 轮次 ID 在实时与历史中可能不同，用开头的几个条目对应。 */
const MAX_ITEM_IDS = 4
const MAX_AGE_MS = 30 * 24 * 60 * 60_000
const MAX_IGNORED = 4000

export interface UnfinishedTurn {
  agent: AgentKind
  threadId: string
  turnId: string
  itemIds: string[]
  at: number
  /** 所在进程已意外退出。没有此标记的是正在进行的轮次。 */
  lost?: true
}

const keyOf = (agent: AgentKind, threadId: string) => JSON.stringify([agent, threadId])

function parseTurn(value: unknown): UnfinishedTurn | null {
  if (!isRecord(value) || !isAgentKind(value.agent) || typeof value.threadId !== 'string' || !value.threadId ||
    typeof value.turnId !== 'string' || typeof value.at !== 'number' || !Array.isArray(value.itemIds)) return null
  return { agent: value.agent, threadId: value.threadId, turnId: value.turnId, at: value.at,
    itemIds: value.itemIds.filter((id): id is string => typeof id === 'string').slice(0, MAX_ITEM_IDS),
    ...(value.lost === true ? { lost: true } : {}) }
}

export class UnfinishedTurns {
  private readonly file: string
  private readonly turns = new Map<string, UnfinishedTurn>()
  /** 临时侧聊和子 Agent 会话不能单独继续，不记录。 */
  private readonly ignored = new Set<string>()

  constructor(stateDir: string, private readonly log: (message: string) => void, private readonly now: () => number = Date.now) {
    this.file = path.join(stateDir, FILE_NAME)
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (!Array.isArray(saved)) return
      for (const value of saved.slice(-MAX_TURNS)) {
        const turn = parseTurn(value)
        if (turn && this.now() - turn.at < MAX_AGE_MS) this.turns.set(keyOf(turn.agent, turn.threadId), turn)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log('未完成轮次记录读取失败') // i18n-ignore: 仅进日志
    }
  }

  /** 进程意外退出后调用：把仍在进行的轮次转为未完成，返回新增的部分。不带 agent 时处理全部（daemon 启动）。 */
  lose(agent?: AgentKind, threads?: ReadonlySet<string>): UnfinishedTurn[] {
    const lost: UnfinishedTurn[] = []
    for (const turn of this.turns.values()) {
      if (turn.lost || (agent && turn.agent !== agent) || (threads && !threads.has(turn.threadId))) continue
      turn.lost = true
      lost.push(turn)
    }
    if (lost.length) this.save()
    return lost
  }

  /** 用户要求停止或重启时不再提示继续。 */
  forget(agent: AgentKind, threadId?: string): void {
    let changed = false
    for (const [key, turn] of this.turns) {
      if (turn.lost || turn.agent !== agent || (threadId !== undefined && turn.threadId !== threadId)) continue
      changed = this.turns.delete(key) || changed
    }
    if (changed) this.save()
  }

  lost(agent: AgentKind, threadId: string): UnfinishedTurn | undefined {
    const turn = this.turns.get(keyOf(agent, threadId))
    return turn?.lost ? turn : undefined
  }

  isActive(agent: AgentKind, threadId: string): boolean {
    const turn = this.turns.get(keyOf(agent, threadId))
    return !!turn && !turn.lost
  }

  observe(agent: AgentKind, msg: Record<string, unknown>): void {
    const { method, params } = msg
    if (typeof method !== 'string' || !isRecord(params)) return
    if (method === 'thread/started') {
      const thread = params.thread
      if (isRecord(thread) && typeof thread.id === 'string' && (thread.ephemeral === true || thread.parentThreadId)) {
        this.ignored.add(keyOf(agent, thread.id))
        if (this.ignored.size > MAX_IGNORED) this.ignored.delete(this.ignored.values().next().value!)
      }
      return
    }
    const threadId = params.threadId
    if (typeof threadId !== 'string' || !threadId) return
    const key = keyOf(agent, threadId)
    const current = this.turns.get(key)
    if (method === 'turn/started') {
      if (!isRecord(params.turn) || typeof params.turn.id !== 'string' || this.ignored.has(key)) return
      // Claude 把开场消息直接放在轮次里，不再单独发条目事件。
      const items: unknown[] = Array.isArray(params.turn.items) ? params.turn.items : []
      const itemIds = items.flatMap((item) => isRecord(item) && typeof item.id === 'string' ? [item.id] : []).slice(0, MAX_ITEM_IDS)
      this.turns.delete(key)
      this.turns.set(key, { agent, threadId, turnId: params.turn.id, itemIds, at: this.now() })
      if (this.turns.size > MAX_TURNS) this.turns.delete(this.turns.keys().next().value!)
      this.save()
    } else if (!current) return
    else if (method === 'item/started' || method === 'item/completed') {
      const item = params.item
      if (current.lost || current.itemIds.length >= MAX_ITEM_IDS || !isRecord(item) || typeof item.id !== 'string' ||
        current.itemIds.includes(item.id) || (typeof params.turnId === 'string' && params.turnId !== current.turnId)) return
      current.itemIds.push(item.id)
      this.save()
    } else if (method === 'turn/completed' || method === 'turn/aborted') {
      // 上一轮的结束事件可能晚于新一轮开始。
      const id = isRecord(params.turn) ? params.turn.id : params.turnId
      if (current.lost || (typeof id === 'string' && id !== current.turnId)) return
      this.turns.delete(key)
      this.save()
    } else if (method === 'thread/deleted' || method === 'thread/reverted') {
      this.turns.delete(key)
      this.save()
    }
  }

  private save(): void {
    const tmp = `${this.file}.${process.pid}.tmp`
    try {
      fs.writeFileSync(tmp, `${JSON.stringify([...this.turns.values()])}\n`, { mode: 0o600 })
      fs.renameSync(tmp, this.file)
    } catch {
      this.log('未完成轮次记录保存失败') // i18n-ignore: 仅进日志
    }
  }
}

/** 把历史里的这一轮标为中断。没拿到结果的工具不会再有结果，避免一直显示运行中。 */
export function interruptTurn(turn: Record<string, unknown>): Record<string, unknown> {
  return {
    ...turn,
    status: 'interrupted',
    error: { message: UNFINISHED_TURN_MESSAGE, codexErrorInfo: null, additionalDetails: null, misalignment: null },
    ...(Array.isArray(turn.items) ? { items: turn.items.map((item: unknown) =>
      isRecord(item) && item.status === 'inProgress' ? { ...item, status: 'failed' } : item) } : {}),
  }
}

/** Codex 按轮次 ID、Claude 按条目 ID 对应。已有明确失败原因的轮次保持原样。 */
export function markUnfinishedTurn(turn: unknown, lost: UnfinishedTurn): unknown {
  if (!isRecord(turn) || turn.status === 'failed' || turn.status === 'inProgress') return turn
  const matches = turn.id === lost.turnId || (Array.isArray(turn.items) &&
    turn.items.some((item: unknown) => isRecord(item) && typeof item.id === 'string' && lost.itemIds.includes(item.id)))
  return matches ? interruptTurn(turn) : turn
}

/** 处理 thread/read、thread/resume 的 thread.turns 与 thread/turns/list 的 data。 */
export function markUnfinishedHistory(
  result: unknown, pageThreadId: string | undefined, find: (threadId: string) => UnfinishedTurn | undefined,
): unknown {
  if (!isRecord(result)) return result
  if (pageThreadId && Array.isArray(result.data)) {
    const lost = find(pageThreadId)
    return lost ? { ...result, data: result.data.map((turn: unknown) => markUnfinishedTurn(turn, lost)) } : result
  }
  const thread = result.thread
  if (!isRecord(thread) || typeof thread.id !== 'string' || !Array.isArray(thread.turns) || !thread.turns.length) return result
  const lost = find(thread.id)
  return lost ? { ...result, thread: { ...thread, turns: thread.turns.map((turn: unknown) => markUnfinishedTurn(turn, lost)) } } : result
}
