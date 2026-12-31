import { DEFAULT_REPLY_LANGUAGE, REPLY_TRANSLATION_METHOD, type TranslationUpdate } from '@qn/protocol'
import { asRecord, scalarText, type Json } from '../agentV2'
import { scopeKey, type TranslationHistory } from './history'
import { translate, type TranslationUsage } from './provider'
import { protect } from './text'

type Candidate = { turnId: string; itemId: string; text: string }
type Job = { key: string; controller: AbortController }

function candidate(turnId: string, item: Json | null): Candidate | undefined {
  if (!turnId || item?.type !== 'agentMessage' || item.phase === 'commentary' ||
    (Array.isArray(item.questions) && item.questions.length)) return
  const itemId = scalarText(item.id)
  const text = scalarText(item.text)
  if (itemId && text.trim()) return { turnId, itemId, text }
}

// The response is not streamed, so the wait has to cover generating the whole translation.
function replyTimeout(text: string) {
  return Math.min(180_000, 30_000 + text.length * 10)
}

export class ReplyTranslator {
  private latest = new Map<string, Candidate>()
  private jobs = new Map<string, Job>()

  constructor(private history: TranslationHistory, private recorder: () => (usage: TranslationUsage) => void) {}

  cancel(key?: string) {
    if (key) this.latest.delete(key)
    else this.latest.clear()
    for (const job of this.jobs.values()) {
      if (!key || key === job.key) job.controller.abort()
    }
  }

  // Codex may close a turn with no items. The bridges can supply the full turn instead.
  notification(agent: string, msg: Json, config: TranslationUpdate, active: (key: string) => boolean, emit: (msg: Json) => void) {
    const p = asRecord(msg.params)
    const threadId = scalarText(p?.threadId)
    if (!p || !threadId) return
    const key = scopeKey(agent, threadId)
    if (msg.method === 'thread/deleted') return this.cancel(key)
    if (!active(key)) return
    if (msg.method === 'turn/started' || msg.method === 'turn/aborted') {
      this.latest.delete(key)
      return
    }
    if (msg.method === 'item/completed') {
      const item = asRecord(p.item)
      if (item?.type !== 'agentMessage') return
      const last = candidate(scalarText(p.turnId), item)
      if (last) this.latest.set(key, last)
      else this.latest.delete(key)
      return
    }
    if (msg.method !== 'turn/completed') return
    const turn = asRecord(p.turn)
    const turnId = scalarText(turn?.id) || scalarText(p.turnId)
    const previous = this.latest.get(key)
    if (previous?.turnId === turnId) this.latest.delete(key)
    if (!turnId || (turn?.status && turn.status !== 'completed')) return
    const item = Array.isArray(turn?.items) && turn.items.findLast(entry => asRecord(entry)?.type === 'agentMessage')
    const last = item ? candidate(turnId, asRecord(item)) : previous?.turnId === turnId ? previous : undefined
    if (!last) return
    this.start(agent, threadId, last, config, emit)
  }

  start(agent: string, threadId: string, reply: Candidate, config: TranslationUpdate, emit: (msg: Json) => void): boolean {
    const key = scopeKey(agent, threadId)
    const { turnId, itemId, text } = reply
    const id = JSON.stringify([key, turnId, itemId])
    if (this.jobs.has(id)) return true
    const publish = (status: string, translation?: string) => emit({
      method: REPLY_TRANSLATION_METHOD, params: { threadId, turnId, itemId, status, translation },
    })
    const cached = this.history.reply(key, itemId, turnId, text)
    if (cached) {
      publish('ready', cached)
      return true
    }
    const source = protect(text, config.replyLanguage ?? DEFAULT_REPLY_LANGUAGE)
    if (!source) return false
    const controller = new AbortController()
    this.jobs.set(id, { key, controller })
    publish('pending')
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(replyTimeout(source.masked))])
    void translate(config, source.masked, signal, this.recorder(), key, 'reply').then(result => {
      signal.throwIfAborted()
      const translation = source.restore(result)
      if (translation === text.trim()) return publish('unchanged')
      this.history.putReply(key, itemId, turnId, text, translation)
      publish('ready', translation)
    }).catch(() => publish(controller.signal.aborted ? 'unchanged' : 'failed'))
      .finally(() => this.jobs.delete(id))
    return true
  }
}
