import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { asRecord, scalarText, type Json } from '../agentV2'
import { parseQuestionTranslation, type QuestionTranslation } from '@qn/protocol'
import { parseAsyncQuestions } from '../../../codex-client/src/asyncQuestions'
import { questionTranslationTexts } from '../../../codex-client/src/userInput'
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

type ReplyRow = { itemId: string; turnId: string; sourceHash: string; translation: string }
type QuestionRow = { itemId: string; sourceHash: string; questionTranslation: QuestionTranslation }
type Thread = { rows: TranslationRow[]; replies: ReplyRow[]; questions: QuestionRow[]; ephemeral?: boolean }

function sourceHash(text: string) {
  return createHash('sha256').update(text.trim()).digest('hex')
}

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
      typeof row.sent === 'string' && typeof row.original === 'string') : [],
      replies: Array.isArray(rows) ? rows.filter(row => row && typeof row.sourceHash === 'string' &&
        typeof row.itemId === 'string' && typeof row.turnId === 'string' && typeof row.translation === 'string') : [],
      questions: Array.isArray(rows) ? rows.flatMap(row => {
        const raw = row?.questionTranslation
        const questionTranslation = Array.isArray(raw) && !raw.length ? [] : parseQuestionTranslation(raw)
        return questionTranslation && typeof row.itemId === 'string' && typeof row.sourceHash === 'string'
          ? [{ itemId: row.itemId, sourceHash: row.sourceHash, questionTranslation }] : []
      }) : [],
    }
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
      saveJson(path.join(this.dir, key + '.json'), [...thread.rows, ...thread.replies, ...thread.questions])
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

  reply(key: string, itemId: string, turnId: string, text: string) {
    if (!this.files.has(key + '.json') && !this.cache.has(key)) return
    const { replies } = this.thread(key)
    if (!replies.length) return
    const hash = sourceHash(text)
    return replies.find(row => row.sourceHash === hash && row.itemId === itemId &&
      (!turnId || turnId === row.turnId))?.translation
  }

  putReply(key: string, itemId: string, turnId: string, text: string, translation: string) {
    const thread = this.thread(key)
    const row = { itemId, turnId, sourceHash: sourceHash(text), translation }
    this.save(key, { ...thread, replies: [...thread.replies, row] })
  }

  question(key: string, itemId: string, texts: string[]) {
    if (!this.files.has(key + '.json') && !this.cache.has(key)) return
    const hash = sourceHash(JSON.stringify(texts))
    return this.thread(key).questions.find(row => row.itemId === itemId && row.sourceHash === hash)?.questionTranslation
  }

  putQuestion(key: string, itemId: string, texts: string[], questionTranslation: QuestionTranslation) {
    const thread = this.thread(key)
    const row = { itemId, sourceHash: sourceHash(JSON.stringify(texts)), questionTranslation }
    this.save(key, { ...thread, questions: [...thread.questions.filter(entry => entry.itemId !== itemId), row] })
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
    if (item?.type === 'agentMessage' && typeof item.text === 'string') {
      const translation = this.reply(key, scalarText(item.id), turnId, item.text)
      if (translation) item.qingcodeReplyTranslation = translation
      if (Array.isArray(item.questions) && item.questions.length) {
        const id = scalarText(item.id)
        const texts = questionTranslationTexts(parseAsyncQuestions(id, item.questions))
        const question = this.question(key, id, texts)
        if (question?.length) item.qingcodeQuestionTranslation = question
      }
      return
    }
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

  private turn(key: string, value: unknown, bridgeHistory = false) {
    const turn = asRecord(value)
    if (!Array.isArray(turn?.items)) return
    for (const item of turn.items) this.item(key, item, scalarText(turn.id))
    // Claude and pi can rebuild both turn and item IDs from native history.
    if (!bridgeHistory) return
    const last = asRecord(turn.items.findLast(entry => asRecord(entry)?.type === 'agentMessage'))
    if (!last || last.qingcodeReplyTranslation || typeof last.text !== 'string') return
    const replies = this.thread(key).replies
    if (!replies.length) return
    const hash = sourceHash(last.text)
    const matches = replies.filter(row => row.sourceHash === hash)
    if (matches.length === 1) last.qingcodeReplyTranslation = matches[0]!.translation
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
      const parent = call.method === 'thread/fork' ? this.thread(scopeKey(agent, call.threadId)) : undefined
      const rows = parent?.rows.filter(row => row.confirmed) ?? []
      const replies = parent?.replies ?? []
      const questions = parent?.questions ?? []
      const last = call.lastTurnId ? rows.findLastIndex(row => row.turnId === call.lastTurnId) : -1
      if (rows.length || replies.length || questions.length || call.ephemeral) this.save(key, {
        replies: replies.slice(), questions: questions.slice(),
        ephemeral: call.ephemeral, rows: last < 0 ? rows.slice() : rows.slice(0, last + 1),
      })
    }
    if (call.id && call.method === 'turn/start') {
      const turnId = scalarText(asRecord(result.turn)?.id)
      const row = this.find(key, call.id)
      if (turnId && row && !row.turnId) this.put(key, { ...row, turnId })
    }
    this.turn(key, result.turn)
    const bridgeHistory = agent === 'pi' || agent === 'claude'
    if (Array.isArray(thread?.turns)) for (const turn of thread.turns) this.turn(key, turn, bridgeHistory)
    if (Array.isArray(result.data)) {
      for (const entry of result.data) {
        if (call.method === 'thread/items/list') this.item(key, entry, '')
        else this.turn(key, entry, bridgeHistory)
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
