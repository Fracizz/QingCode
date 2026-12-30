import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { asRecord, scalarText, type Json } from '../agentV2'
import { stripUserAttachmentNotes } from '../../../codex-client/src/userText'

export type TranslationRow = {
  id: string
  original: string
  sent: string
  language: string
  model: string
  itemId?: string
  turnId?: string
  confirmed?: boolean
}
export type TranslationCall = {
  method: string
  threadId: string
  id?: string
  ephemeral?: boolean
  lastTurnId?: string
}

export function saveJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + randomUUID()
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

export function readJson(file: string) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export function scopeKey(agent: string, thread: string) {
  return createHash('sha256').update(JSON.stringify([agent, thread])).digest('hex')
}

type Thread = { rows: TranslationRow[]; ephemeral?: boolean }

export class TranslationHistory {
  private cache = new Map<string, Thread>()
  private files = new Set<string>()

  constructor(private dir: string) {
    // Failure to read ancillary data must not prevent the daemon from starting.
    try { this.files = new Set(fs.readdirSync(dir)) }
    catch { /* A clean install has no translations yet. */ }
  }

  private thread(key: string) {
    let thread = this.cache.get(key)
    if (thread) return thread
    const file = key + '.json'
    const rows = this.files.has(file) ? readJson(path.join(this.dir, file)) : undefined
    thread = { rows: Array.isArray(rows) ? rows.filter(row => row && typeof row.id === 'string' &&
      typeof row.sent === 'string' && typeof row.original === 'string') : [] }
    this.cache.set(key, thread)
    if (this.cache.size > 32) {
      for (const [old, value] of this.cache) {
        if (!value.ephemeral && old !== key) { this.cache.delete(old); break }
      }
    }
    return thread
  }

  private save(key: string, thread: Thread) {
    if (!thread.ephemeral) {
      saveJson(path.join(this.dir, key + '.json'), thread.rows)
      this.files.add(key + '.json')
    }
    this.cache.set(key, thread)
  }

  find(key: string, id: string) {
    return this.thread(key).rows.find(row => row.id === id)
  }

  hasTranslation(key: string, id: string) {
    // A damaged mapping must not interrupt a normal pi turn after the session becomes busy.
    try { return !!this.find(key, id) }
    catch { return false }
  }

  put(key: string, row: TranslationRow) {
    const thread = this.thread(key)
    const rows = thread.rows.slice()
    const index = rows.findIndex(entry => entry.id === row.id)
    if (index < 0) rows.push(row)
    else rows[index] = row
    this.save(key, { ...thread, rows })
  }

  private remove(key: string) {
    this.cache.delete(key)
    if (this.files.has(key + '.json')) {
      fs.rmSync(path.join(this.dir, key + '.json'), { force: true })
      this.files.delete(key + '.json')
    }
  }

  // Only attach metadata to actual Agent items. Never synthesize a history row from a pending send.
  private item(key: string, value: unknown, turnId: string) {
    const item = asRecord(value)
    if (item?.type !== 'userMessage' || !Array.isArray(item.content)) return
    const thread = this.thread(key)
    if (!thread.rows.length) return
    const client = scalarText(item.clientId)
    const id = scalarText(item.id)
    const candidates = thread.rows.filter(row => client ? client === row.id : id && (row.id === id || row.itemId === id))
    // Only use a turn fallback when both the record and the returned item lack stronger identifiers.
    if (!client && !candidates.length && turnId) {
      const byTurn = thread.rows.filter(row => !row.itemId && turnId === row.turnId)
      if (byTurn.length === 1) candidates.push(byTurn[0]!)
    }
    const text = item.content.map(part => scalarText(asRecord(part)?.text)).filter(Boolean).join('\n')
    const matches = candidates.filter(row => row.sent && text.includes(row.sent))
    const row = matches.length === 1 ? matches[0] : undefined
    if (!row || text.indexOf(row.sent) !== text.lastIndexOf(row.sent)) return
    item.qingcodeTranslation = {
      original: row.original, sent: row.sent, language: row.language, model: row.model,
    }
    if (!row.confirmed || (!row.itemId && id) || (!row.turnId && turnId)) {
      this.put(key, { ...row, confirmed: true, itemId: row.itemId || id, turnId: row.turnId || turnId })
    }
  }

  private turn(key: string, value: unknown) {
    const turn = asRecord(value)
    if (Array.isArray(turn?.items)) for (const item of turn.items) this.item(key, item, scalarText(turn.id))
  }

  notification(agent: string, msg: Json) {
    const p = asRecord(msg.params)
    if (!p || typeof p.threadId !== 'string') return
    const key = scopeKey(agent, p.threadId)
    if (msg.method === 'thread/deleted') return this.remove(key)
    this.item(key, p.item, scalarText(p.turnId))
    this.turn(key, p.turn)
  }

  response(agent: string, call: TranslationCall, value: unknown) {
    const result = asRecord(value)
    if (!result) return
    const thread = asRecord(result.thread)
    const key = scopeKey(agent, scalarText(thread?.id) || call.threadId)
    if (call.method === 'thread/delete') return this.remove(key)
    if (thread?.id && (call.method === 'thread/fork' || call.method === 'thread/start')) {
      const rows = call.method === 'thread/fork'
        ? this.thread(scopeKey(agent, call.threadId)).rows.filter(row => row.confirmed) : []
      const last = call.lastTurnId ? rows.findLastIndex(row => row.turnId === call.lastTurnId) : -1
      if (rows.length || call.ephemeral) this.save(key, {
        ephemeral: call.ephemeral, rows: last < 0 ? rows.slice() : rows.slice(0, last + 1),
      })
    }
    if (call.id && call.method === 'turn/start') {
      const turnId = scalarText(asRecord(result.turn)?.id)
      const row = this.find(key, call.id)
      if (turnId && row && !row.turnId) this.put(key, { ...row, turnId })
    }
    this.turn(key, result.turn)
    if (Array.isArray(thread?.turns)) for (const turn of thread.turns) this.turn(key, turn)
    if (Array.isArray(result.data)) {
      for (const entry of result.data) {
        if (call.method === 'thread/items/list') this.item(key, entry, '')
        else this.turn(key, entry)
      }
    }
  }

  search(agent: string, threadId: string, text: string) {
    const key = scopeKey(agent, threadId)
    if (!this.files.has(key + '.json')) return
    try {
      const matches = this.thread(key).rows.filter(row => row.confirmed && stripUserAttachmentNotes(row.sent) === text)
      if (matches.length === 1) return matches[0]!.original
    } catch { /* Keep the native transcript searchable. */ }
  }
}
