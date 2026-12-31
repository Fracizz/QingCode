import { DEFAULT_REPLY_LANGUAGE, type QuestionTranslation, type TranslationUpdate } from '@qn/protocol'
import { asRecord } from '../agentV2'
import { translate, type TranslationUsage } from './provider'
import { protect } from './text'

const MAX_QUESTION_BYTES = 16 * 1024

export class QuestionTranslator {
  private jobs = new Map<string, { agent: string; key: string; controller: AbortController }>()

  cancelWhere(match: (agent: string, key: string) => boolean) {
    for (const { agent, key, controller } of this.jobs.values()) {
      if (match(agent, key)) controller.abort()
    }
  }

  start(agent: string, key: string, identity: string, texts: string[], config: TranslationUpdate,
    usage: (usage: TranslationUsage) => void, publish: (pairs: QuestionTranslation) => void) {
    if (Buffer.byteLength(JSON.stringify(texts)) > MAX_QUESTION_BYTES) return
    const id = JSON.stringify([key, identity, texts])
    if (this.jobs.has(id)) return
    const fields = texts.flatMap((original, index) => {
      const source = protect(original, config.replyLanguage ?? DEFAULT_REPLY_LANGUAGE)
      return source ? [{ id: 'QC' + index, original, source }] : []
    })
    if (!fields.length) return
    const controller = new AbortController()
    this.jobs.set(id, { agent, key, controller })
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)])
    const input = JSON.stringify(Object.fromEntries(fields.map(({ id, source }) => [id, source.masked])))
    void translate(config, input, signal, usage, key, 'questions').then(result => {
      signal.throwIfAborted()
      if (Buffer.byteLength(result) > MAX_QUESTION_BYTES) return
      const output = asRecord(JSON.parse(result))
      if (!output || Object.keys(output).length !== fields.length) return
      const pairs: QuestionTranslation = []
      for (const { id, original, source } of fields) {
        const value = output[id]
        if (typeof value !== 'string' || !value.trim()) return
        const translated = source.restore(value.trim())
        if (original.trim() !== translated) pairs.push([original, translated])
      }
      publish(pairs)
    }).catch(() => {
      // The question is already visible and can still be answered.
    }).finally(() => this.jobs.delete(id))
  }
}
