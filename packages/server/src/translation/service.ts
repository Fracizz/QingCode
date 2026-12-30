import fs from 'node:fs'
import path from 'node:path'
import type { TranslationSettings, TranslationUpdate } from '@qn/protocol'
import { asRecord, scalarText, type Json } from '../agentV2'
import { TranslationHistory, scopeKey, readJson, saveJson, type TranslationCall } from './history'
import { configuration, defaults, models, translate, TranslationError } from './provider'
import { messageBody, protect } from './text'

type State = { config: TranslationUpdate; overrides: Record<string, boolean>; requests: number; tokens: number }

export class TranslationService {
  readonly history: TranslationHistory
  private file: string
  private state: State
  private pending = new Map<string, AbortController>()
  private broken = false
  private configured = false
  private skipping = new Set<string>()

  constructor(root: string, private changed: () => void = () => {}) {
    this.file = path.join(root, 'translation', 'settings.json')
    this.history = new TranslationHistory(path.join(root, 'translation', 'messages'))
    this.state = { config: defaults, overrides: {}, requests: 0, tokens: 0 }
    try {
      const saved = asRecord(readJson(this.file))
      if (saved) {
        const config = configuration(asRecord(saved.config) ?? {}, defaults)
        const overrides = asRecord(saved.overrides) ?? {}
        this.configured = true
        this.state = {
          config, overrides: Object.fromEntries(Object.entries(overrides).filter(([, value]) => typeof value === 'boolean')) as Record<string, boolean>,
          requests: Number(saved.requests) || 0, tokens: Number(saved.tokens) || 0,
        }
      }
    } catch { this.broken = true }
  }

  private update(next: State) {
    saveJson(this.file, next)
    if (this.state.config.enabled && !next.config.enabled) {
      this.skipping.clear()
      for (const controller of this.pending.values()) controller.abort()
    }
    this.state = next
    this.configured = true
    this.changed()
  }

  private active(key: string) {
    return this.state.config.enabled && this.state.overrides[key] !== false
  }

  private count(tokens: number) {
    this.update({ ...this.state, tokens: this.state.tokens + tokens, requests: this.state.requests + 1 })
  }

  async request(method: string, agent: string, p: Json, admin: boolean): Promise<TranslationSettings | string | string[]> {
    const thread = typeof p.threadId === 'string' ? p.threadId : ''
    const key = scopeKey(agent, thread)
    if (method === 'translation.skip') {
      if (!thread || typeof p.skip !== 'boolean') throw new TranslationError('无效的翻译选项')
      if (p.skip) this.skipping.add(key)
      else this.skipping.delete(key)
      this.changed()
    } else if (method === 'translation.toggle') {
      if (typeof p.enabled !== 'boolean' && !(thread && p.enabled === null)) throw new TranslationError('无效的翻译选项')
      if (this.broken || !this.configured) throw new TranslationError('请先在电脑上配置节点翻译服务')
      this.skipping.delete(key)
      const overrides = { ...this.state.overrides }
      if (thread) {
        if (p.enabled === null) delete overrides[key]
        else overrides[key] = p.enabled
        this.update({ ...this.state, overrides })
      } else this.update({ ...this.state, config: { ...this.state.config, enabled: p.enabled === true } })
    } else if (method === 'translation.cancel') {
      this.pending.get(key)?.abort()
    } else if (method === 'translation.clear' && admin) {
      for (const controller of this.pending.values()) controller.abort()
      this.skipping.clear()
      fs.rmSync(this.file, { force: true })
      this.state = { config: defaults, overrides: {}, requests: 0, tokens: 0 }
      this.configured = false
      this.broken = false
      this.changed()
    } else if (method !== 'translation.read') {
      if (!admin) throw new TranslationError('请在节点本机或 SSH 连接中配置翻译服务')
      const next = configuration(method === 'translation.models' ? { ...p, model: 'list' } : p, this.state.config)
      if (method === 'translation.models') return models(next)
      if (method === 'translation.test') {
        // i18n-ignore: fixed Chinese translation sample
        const result = await translate(next, '检查登录页面，暂时不要修改代码。', AbortSignal.timeout(10000))
        if (!this.broken && this.configured) this.count(result.tokens)
        return result.text
      }
      if (method !== 'translation.configure') throw new TranslationError('无效的翻译选项')
      this.update({ ...this.state, config: next })
      this.broken = false
    }
    const { config, overrides, requests, tokens } = this.state
    const { apiKey, ...visible } = config
    const override = thread ? overrides[key] ?? null : null
    return { ...visible, override, configured: this.configured, skipNext: this.skipping.has(key), hasKey: !!apiKey, canConfigure: admin,
      active: this.active(key), pending: this.pending.has(key), requests, tokens }
  }

  // Return synchronously when translation is off. The normal delivery path stays synchronous.
  prepare(agent: string, call: TranslationCall, params: Json, skipTranslation = false): Promise<Json> | undefined {
    const id = call.id
    if (!id || !call.threadId || /^[0-9a-f]{8}-5143-8/i.test(id)) return
    const key = scopeKey(agent, call.threadId)
    if (this.pending.has(key)) return Promise.reject(new TranslationError('上一条消息仍在翻译，请稍后重试'))
    if (skipTranslation) return
    if (this.broken) return Promise.reject(new TranslationError('节点翻译配置损坏，请重新配置'))
    const config = this.state.config
    if (!this.active(key)) return
    const source = messageBody(params.input)
    if (!source) return
    const masked = protect(source.body, config.language)
    if (!masked) return
    if (this.skipping.delete(key)) {
      this.changed()
      return
    }
    const controller = new AbortController()
    this.pending.set(key, controller)
    this.changed()
    const timer = setTimeout(() => controller.abort(), 12000)
    const run = async () => {
      let row = this.history.find(key, id)
      if (row && row.original !== source.body) throw new TranslationError('本次消息内容已改变，请重新发送')
      if (!row) {
        const result = await translate(config, masked.masked, controller.signal, key)
        controller.signal.throwIfAborted()
        this.count(result.tokens)
        const translated = masked.restore(result.text)
        if (translated === source.body) return params
        const sent = translated + (config.replyChinese ? '\n\nPlease respond in Simplified Chinese.' : '')
        row = { id, original: source.body, sent, model: config.model, language: config.language }
        this.history.put(key, row)
      }
      const text = row.sent + source.suffix
      return { ...params, input: (params.input as unknown[]).map(part => part === source.part ? { ...source.part, text } : part) }
    }
    return run().finally(() => {
      clearTimeout(timer)
      this.pending.delete(key)
      this.changed()
    })
  }
}
