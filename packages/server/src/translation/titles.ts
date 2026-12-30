import fs from 'node:fs'
import path from 'node:path'
import { withoutLeadingImages, type TranslationUpdate } from '@qn/protocol'
import { asRecord, scalarText, type Json } from '../agentV2'
import { stripUserAttachmentNotes } from '../../../codex-client/src/userText'
import { readJson, saveJson, scopeKey, type TranslationRow } from './history'
import { translate, type TranslationUsage } from './provider'
import { protect } from './text'

type Title = { original: string; sent: string; confirmed?: boolean; source?: string; translated?: string }
type Opening = { agent: string; expires: number; itemId?: string; language?: string; controller?: AbortController }

// Identify the script locally. Ambiguous languages can always use the original first line.
function languageOf(text: string) {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 'Japanese'
  if (/\p{Script=Hangul}/u.test(text)) return 'Korean'
  if (/\p{Script=Han}/u.test(text)) return 'Simplified Chinese'
  if (/\b(the|this|please|check|fix|update|add|how|what|why|can|is)\b/i.test(text)) return 'English'
}

function firstLine(value: string) {
  return withoutLeadingImages(stripUserAttachmentNotes(value)).trim().split(/\r?\n/, 1)[0]!.trim().slice(0, 200)
}

function openingTitle(row: TranslationRow) {
  const original = firstLine(row.original)
  const sent = firstLine(row.sent)
  if (original && sent && original !== sent) return { original, sent, confirmed: true }
}

// Thread lists use the small title records. Repair can consult the history for a stale preview.
export class TitleTranslator {
  private files = new Set<string>()
  private cache = new Map<string, Title>()
  private openings = new Map<string, Opening>()

  constructor(private dir: string, private recorder: () => (usage: TranslationUsage) => void,
    private firstConfirmed: (key: string) => TranslationRow | undefined) {
    try { this.files = new Set(fs.readdirSync(dir)) } catch { /* No saved titles. */ }
  }

  private remember(key: string, title: Title) {
    this.cache.set(key, title)
    if (this.cache.size > 2048) this.cache.delete(this.cache.keys().next().value!)
  }

  private read(key: string) {
    const cached = this.cache.get(key)
    if (cached || !this.files.has(key + '.json')) return cached
    try {
      const value = asRecord(readJson(path.join(this.dir, key + '.json')))
      if (typeof value?.original !== 'string' || typeof value.sent !== 'string') return
      const title = { original: value.original, sent: value.sent, confirmed: value.confirmed === true,
        source: scalarText(value.source), translated: scalarText(value.translated) }
      this.remember(key, title)
      return title
    } catch { return }
  }

  private save(key: string, title: Title) {
    this.remember(key, title)
    try {
      saveJson(path.join(this.dir, key + '.json'), title)
      this.files.add(key + '.json')
    } catch { /* Title persistence must never block delivery. */ }
  }

  start(agent: string, threadId: string) {
    const key = scopeKey(agent, threadId)
    this.openings.set(key, { agent, expires: Date.now() + 30 * 60_000 })
    if (this.openings.size > 256) this.cancel(this.openings.keys().next().value!)
  }

  needsLanguage(key: string, masked: string) {
    const opening = this.openings.get(key)
    return opening && opening.expires >= Date.now() && !opening.itemId && !languageOf(masked)
  }

  record = (key: string, itemId: string, row?: TranslationRow) => {
    const opening = this.openings.get(key)
    if (!opening || opening.expires < Date.now()) return
    // A delivered but untranslated opening still owns the title. Older Codex versions
    // can supply the translation match on a later event for the same native item.
    opening.itemId ??= itemId
    if (opening.itemId !== itemId || !row || this.read(key)) return
    const title = openingTitle(row)
    if (!title) return this.cancel(key)
    opening.language = row.sourceLanguage
    this.save(key, title)
  }

  cancel(key: string) {
    this.openings.get(key)?.controller?.abort()
    this.openings.delete(key)
  }

  cancelWhere(test: (agent: string) => boolean) {
    for (const [key, opening] of this.openings) if (test(opening.agent)) this.cancel(key)
  }

  remove(key: string) {
    this.cancel(key)
    this.cache.delete(key)
    if (this.files.delete(key + '.json')) fs.rmSync(path.join(this.dir, key + '.json'), { force: true })
  }

  // Only the first automatic title in a live new chat can initiate a request. Later reads use the exact cached pair.
  display(agent: string, threadId: string, raw: string, field: 'preview' | 'name', config: TranslationUpdate, emit: (note: Json) => void) {
    const key = scopeKey(agent, threadId)
    const title = this.read(key)
    if (!title || !raw.trim()) return raw
    if (agent === 'claude' && field === 'name') {
      this.cancel(key)
      return raw
    }
    const source = firstLine(raw)
    const prefix = source.replace(/(?:…|\.\.\.)$/, '')
    if (source === title.sent || (field === 'preview' && prefix && title.sent.startsWith(prefix))) {
      return title.original
    }
    // Earlier versions could save a title before Codex recorded the first user message.
    // Repair that pair only when the native preview corroborates the confirmed history.
    if (agent === 'codex' && field === 'preview' && !title.confirmed && !title.source) {
      const row = this.firstConfirmed(key)
      const confirmed = row && openingTitle(row)
      if (confirmed && source === confirmed.sent) {
        this.save(key, confirmed)
        return confirmed.original
      }
    }
    if (field === 'preview' && agent !== 'claude') return raw
    if (title.source) {
      if (title.source === source) return title.translated || title.original
      if (field === 'name') this.cancel(key)
      return raw
    }
    const opening = this.openings.get(key)
    if (!opening || opening.expires < Date.now() || !source || raw.length > 200 || /[\r\n]/.test(raw)) return raw
    const language = opening.language ?? languageOf(title.original)
    if (language && languageOf(source) === language) {
      this.cancel(key)
      return raw
    }
    const masked = language && protect(source, language)
    this.save(key, { ...title, source })
    if (!language || !masked) {
      this.cancel(key)
      return title.original
    }
    const controller = new AbortController()
    opening.controller = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)])
    void translate({ ...config, language }, masked.masked, signal, this.recorder(), key, 'title').then(result => {
      signal.throwIfAborted()
      const translated = masked.restore(result).trim()
      if (!translated || translated.length > 200 || /[\p{Cc}\u2028\u2029]/u.test(translated) || translated === source) return
      this.save(key, { ...title, source, translated })
      emit({ method: 'thread/name/updated', params: { threadId, threadName: translated } })
    }).catch(() => { /* Keep the original preview on failure. */ }).finally(() => this.openings.delete(key))
    return title.original
  }
}
