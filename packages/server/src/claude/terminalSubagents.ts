import type { TerminalSubagent } from '@qn/protocol'

type RecordValue = Record<string, unknown>
type Spawn = { toolId: string; agentId?: string; name: string; description: string }
type Detail = Pick<TerminalSubagent, 'activity' | 'result' | 'status' | 'startedAt' | 'updatedAt'>

export type AgentTrace = Detail & {
  spawns: Spawn[]
  pendingHandback?: { toolId: string; report: string }
}
export type AgentMeta = Pick<TerminalSubagent, 'name' | 'description' | 'toolId'> & { parent?: string | null }
export type ChildTrace = { id: string; meta?: AgentMeta; trace: AgentTrace }

export const isAgentId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,64}$/u.test(id)
const isToolId = (id: unknown): id is string => typeof id === 'string' && /^[\w.:/-]{1,128}$/u.test(id)
const object = (value: unknown): RecordValue | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined

function label(value: unknown, max = 160): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

export function agentMetadata(value: unknown, id: string): AgentMeta | undefined {
  const row = object(value)
  if (!row || !label(row.agentType) || typeof row.description !== 'string') return
  const { parentAgentId, spawnDepth, toolUseId } = row
  if (spawnDepth !== undefined && (typeof spawnDepth !== 'number' || !Number.isSafeInteger(spawnDepth) || spawnDepth < 1)) return
  if (parentAgentId !== undefined && (!isAgentId(parentAgentId) || id === parentAgentId || spawnDepth === 1)) return
  if (toolUseId !== undefined && !isToolId(toolUseId)) return
  const parent = parentAgentId ?? (spawnDepth === 1 ? null : undefined)
  if (parent === undefined && !toolUseId) return
  return { name: label(row.agentType, 64), description: label(row.description), toolId: toolUseId, parent }
}

export function emptyTrace(): AgentTrace {
  return { status: 'unknown', activity: [], spawns: [] }
}

/** 只抽取父子关联、摘要和回复。用户的子任务指令、思考内容和工具原始输出不出 daemon。 */
export function applyTraceRow(
  trace: AgentTrace, value: unknown, sessionId: string, id: string | undefined, visible: (text: string) => string,
): void {
  const row = object(value)
  const message = object(row?.message)
  if (!row || !message || row.isMeta === true || row.isSynthetic === true ||
      (row.sessionId !== undefined && row.sessionId !== sessionId) ||
      (row.agentId !== undefined && row.agentId !== id) || (!id && row.isSidechain === true) ||
      (id && row.isSidechain === false && row.agentId === undefined)) return
  if (row.type !== 'assistant' && row.type !== 'user') return
  const blocks = Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content }]
  const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN
  if (id && Number.isFinite(at)) {
    trace.startedAt ??= at
    trace.updatedAt = at
  }
  if (id && row.type === 'assistant') {
    if (row.isApiErrorMessage === true || message.stop_reason === 'refusal') trace.status = 'failed'
    else if (message.model === '<synthetic>') return
    else if (message.stop_reason === 'end_turn') trace.status = 'completed'
    else trace.status = 'working'
  }
  for (const raw of blocks) {
    const block = object(raw)
    if (!block) continue
    if (block.type === 'tool_use' && row.type === 'assistant' && isToolId(block.id) && label(block.name)) {
      const input = object(block.input)
      if ((block.name === 'Agent' || block.name === 'Task') && !trace.spawns.some((s) => s.toolId === block.id)) {
        trace.spawns.push({ toolId: block.id, name: label(input?.subagent_type, 64) || block.name, description: label(input?.description) })
        if (trace.spawns.length > 128) trace.spawns.shift()
      }
      if (!id || trace.activity.some((a) => a.id === block.id)) continue
      // 部分 CLI 用工具交回最终报告，没有 end_turn 文本。只有同一调用的成功回执才能确认送达。
      if (block.name === 'SubagentHandback' && typeof input?.message === 'string') {
        trace.pendingHandback = { toolId: block.id, report: label(visible(input.message), 2048) }
      }
      const summary = label(input?.file_path ?? input?.notebook_path ?? input?.description ?? input?.command ?? input?.pattern)
      trace.activity.push({ id: block.id, tool: label(block.name, 64), summary: summary || undefined, status: 'working' })
      if (trace.activity.length > 12) trace.activity.shift()
      if (trace.status !== 'failed') trace.status = 'working'
    } else if (block.type === 'tool_result' && row.type === 'user') {
      const call = trace.activity.find((a) => a.id === block.tool_use_id)
      if (call) call.status = block.is_error === true ? 'failed' : 'completed'
      if (id && call?.tool === 'SubagentHandback' && trace.pendingHandback?.toolId === call.id && blocks.length === 1) {
        const success = object(row.toolUseResult)?.success
        if (block.is_error === true || success === false) {
          call.status = 'failed'
          trace.status = 'failed'
        } else if (success === true) {
          trace.status = 'completed'
          trace.result = trace.pendingHandback.report || undefined
        }
        delete trace.pendingHandback
      }
      const spawn = trace.spawns.find((s) => s.toolId === block.tool_use_id)
      const agentId = object(row.toolUseResult)?.agentId
      if (spawn && isAgentId(agentId) && blocks.length === 1) spawn.agentId = agentId
    } else if (id && block.type === 'text' && typeof block.text === 'string') {
      if (row.type === 'assistant' && message.model !== '<synthetic>') {
        const text = label(visible(block.text), 2048)
        if (text) trace.result = text
      } else if (row.type === 'user' && /^\[Request interrupted by user(?: for tool use)?\]$/.test(block.text.trim())) {
        trace.status = 'failed'
      }
    }
  }
}

/** 先找唯一的发起记录，再按父级顺序输出。继承父对话的分支可能也含自己的发起记录。 */
export function agentTree(root: AgentTrace, children: ChildTrace[]): TerminalSubagent[] {
  type Owner = { parent?: string; spawn: Spawn }
  const owners = new Map<string, Owner | null>()
  const byAgent = new Map<string, Owner | null>()
  const register = (trace: AgentTrace, parent?: string, selfToolId?: string) => {
    for (const spawn of trace.spawns) {
      if (parent && (spawn.toolId === selfToolId || spawn.agentId === parent)) continue
      const owner = { parent, spawn }
      owners.set(spawn.toolId, owners.has(spawn.toolId) ? null : owner)
      if (spawn.agentId) byAgent.set(spawn.agentId, byAgent.has(spawn.agentId) ? null : owner)
    }
  }
  register(root)
  for (const child of children) register(child.trace, child.id, child.meta?.toolId)

  const pending = new Map<string, TerminalSubagent>()
  const assigned = new Set<string>()
  const duplicated = new Set<string>()
  for (const { id, meta, trace } of children) {
    const named = byAgent.get(id)
    const details = meta ?? named?.spawn
    const toolId = meta?.toolId ?? named?.spawn.toolId
    const owner = toolId ? owners.get(toolId) : undefined
    // 无元数据的旧版只接受唯一匹配的结构化 Agent 工具回执；不能根据标题或时间推断。
    if (!details || named === null || owner === null ||
        (named && named.spawn.toolId !== toolId) || (owner?.spawn.agentId && owner.spawn.agentId !== id) ||
        (meta?.parent === undefined && !owner) ||
        (meta?.parent !== undefined && owner && (owner.parent ?? null) !== meta.parent)) continue
    if (toolId) {
      if (assigned.has(toolId)) duplicated.add(toolId)
      assigned.add(toolId)
    }
    const { status, startedAt, updatedAt, result } = trace
    const activity = trace.activity.filter((call) => call.id !== toolId)
    pending.set(id, {
      id, parentId: meta?.parent ?? owner?.parent, toolId,
      name: details.name, description: details.description,
      status, startedAt, updatedAt, result, activity,
    })
  }
  const tree: TerminalSubagent[] = []
  const ready = new Set<string>()
  // 缺父节点或出现环就留待下一次读，绝不将孤儿提升为根任务。
  while (pending.size) {
    const count = pending.size
    for (const [id, agent] of pending) {
      if (agent.toolId && duplicated.has(agent.toolId)) continue
      if (agent.parentId && !ready.has(agent.parentId)) continue
      ready.add(id)
      tree.push(agent)
      pending.delete(id)
    }
    if (count === pending.size) break
  }
  return tree
}
