import { asRecord, scalarText, type Json } from './agentV2'
import { SteerHistoryStore, isSteerPlacement, type SteerPlacement } from './steerHistory'

type Mode = 'insert' | SteerPlacement
type Call = { method: string; threadId: string; ephemeral?: boolean }
type Pending = { turnId?: string }

// Native history may retain only the server item ID. Bind both IDs on the
// actual echo, never by matching text, timing or position in a turn.
export class SendModeHistory {
  private readonly store: SteerHistoryStore<Mode>
  private readonly cache = new Map<string, Map<string, Mode>>()
  private readonly pending = new Map<string, Pending>()
  private readonly ephemeral = new Set<string>()

  constructor(dir: string, log: (message: string) => void) {
    this.store = new SteerHistoryStore(dir, 'sendMode',
      value => value === 'insert' || isSteerPlacement(value) ? value : undefined, log)
  }

  private rows(key: string) {
    let rows = this.cache.get(key)
    if (!rows) {
      rows = this.store.read(key)
      this.cache.set(key, rows)
      if (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value!)
    }
    return rows
  }

  track(agent: string, thread: string, client: string, insert: boolean, steerTurn?: string) {
    const key = JSON.stringify([agent, thread, client])
    this.pending.delete(key)
    if (!insert && !steerTurn) return
    this.pending.set(key, { turnId: steerTurn })
    if (this.pending.size > 1024) this.pending.delete(this.pending.keys().next().value!)
  }

  inserting(agent: string, thread: string, client: string) {
    const pending = this.pending.get(JSON.stringify([agent, thread, client]))
    return !!pending && !pending.turnId
  }

  private remember(key: string, ids: string[], mode: Mode) {
    const rows = this.rows(key)
    if (ids.every(id => rows.get(id) === mode)) return
    for (const id of ids) rows.set(id, mode)
    if (!this.ephemeral.has(key)) this.store.write(key, rows)
  }

  terminal(sessionId: string, entries: readonly { kind: string; id: string; sendMode?: 'insert' | 'steer' }[],
    confirmed?: { id: string; mode: 'insert' | 'steer' }) {
    const key = JSON.stringify(['terminal', sessionId])
    if (confirmed) this.remember(key, [confirmed.id], confirmed.mode === 'insert' ? 'insert' : 'nextTurn')
    const rows = this.rows(key)
    for (const entry of entries) {
      if (entry.kind !== 'user') continue
      const mode = rows.get(entry.id)
      if (mode) entry.sendMode = mode === 'insert' ? 'insert' : 'steer'
    }
  }

  private item(agent: string, thread: string, raw: unknown, turn: string) {
    const item = asRecord(raw)
    if (item?.type !== 'userMessage') return
    const client = scalarText(item.clientId)
    const id = scalarText(item.id)
    if (!client && !id) return
    const key = JSON.stringify([agent, thread])
    const request = JSON.stringify([agent, thread, client || id])
    const pending = this.pending.get(request)
    let mode = this.rows(key).get(client || id)
    if (pending && (!pending.turnId || turn)) {
      mode = !pending.turnId ? 'insert' : pending.turnId === turn ? 'currentTurn' : 'nextTurn'
      this.pending.delete(request)
      this.remember(key, [client, id].filter(Boolean), mode)
    }
    if (mode === 'insert') item.sendMode = 'insert'
    else if (mode && !item.steering) item.steering = mode
  }

  private turn(agent: string, thread: string, raw: unknown) {
    const turn = asRecord(raw)
    if (Array.isArray(turn?.items)) for (const item of turn.items) this.item(agent, thread, item, scalarText(turn.id))
  }

  private remove(key: string) {
    this.cache.delete(key)
    this.ephemeral.delete(key)
    this.store.remove(key)
  }

  notification(agent: string, msg: Json) {
    const p = asRecord(msg.params)
    if (!p || typeof p.threadId !== 'string') return
    if (msg.method === 'thread/deleted') return this.remove(JSON.stringify([agent, p.threadId]))
    this.item(agent, p.threadId, p.item, scalarText(p.turnId))
    this.turn(agent, p.threadId, p.turn)
  }

  response(agent: string, call: Call, raw: unknown) {
    const result = asRecord(raw)
    const thread = asRecord(result?.thread)
    const id = scalarText(thread?.id) || call.threadId
    if (!id) return
    const key = JSON.stringify([agent, id])
    if (call.ephemeral && (call.method === 'thread/start' || call.method === 'thread/fork')) this.ephemeral.add(key)
    if (call.method === 'thread/delete') return this.remove(key)
    if (!result) return
    this.turn(agent, id, result.turn)
    if (Array.isArray(thread?.turns)) for (const turn of thread.turns) this.turn(agent, id, turn)
    if (Array.isArray(result.data)) for (const entry of result.data) {
      if (call.method === 'thread/items/list') this.item(agent, id, entry, '')
      else this.turn(agent, id, entry)
    }
  }
}
