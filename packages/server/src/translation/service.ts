import fs from 'node:fs'
import path from 'node:path'
import { ASYNC_QUESTION_REPLY_START, AUTO_TRANSLATION_LANGUAGE, outgoingTranslationTimeout, QUESTION_TRANSLATION_METHOD, translationEnabledFor, type OutgoingMessageTranslation, type QuestionTranslation, type TranslationBilling, type TranslationSettings, type TranslationUpdate } from '@qn/protocol'
import { parseAsyncQuestions } from '../../../codex-client/src/asyncQuestions'
import { parseUserInputQuestions, questionTranslationTexts, USER_INPUT_METHOD } from '../../../codex-client/src/userInput'
import { visibleUserMessageText } from '../../../codex-client/src/userText'
import { asRecord, scalarText, type Json } from '../agentV2'
import { TranslationHistory, scopeKey, readJson, saveJson, type TranslationCall } from './history'
import { configuration, defaults, models, nonNegativeNumber, translate, TranslationError, type TranslationUsage } from './provider'
import { TitleTranslator } from './titles'
import { ReplyTranslator } from './replies'
import { QuestionTranslator } from './questions'
import { messageBody, protect, protectAsyncAnswers } from './text'

type State = { config?: TranslationUpdate; overrides: Record<string, boolean>; requests: number; tokens: number; billing: TranslationBilling }
const emptyState: State = { overrides: {}, requests: 0, tokens: 0, billing: { chargedUsd: 0, goAllowanceUsd: 0, unreportedRequests: 0 } }

export class TranslationService {
  readonly history: TranslationHistory
  private titles: TitleTranslator
  private replies = new Map<string, ReplyTranslator>()
  private questions = new QuestionTranslator()
  private file: string
  private state = emptyState
  private pending = new Map<string, { agent: string; controller: AbortController }>()
  private broken = false
  private usageGeneration = 0
  private skipping = new Map<string, string>()

  constructor(root: string, private changed: () => void = () => {}) {
    this.file = path.join(root, 'translation', 'settings.json')
    this.history = new TranslationHistory(path.join(root, 'translation', 'messages'))
    this.titles = new TitleTranslator(path.join(root, 'translation', 'titles'), () => this.usageRecorder(),
      key => this.history.firstConfirmed(key))
    try {
      const saved = asRecord(readJson(this.file))
      if (saved) {
        const config = saved.config === undefined ? undefined : configuration(asRecord(saved.config) ?? {}, defaults)
        const overrides = asRecord(saved.overrides) ?? {}
        const requests = nonNegativeNumber(saved.requests) ?? 0
        const billing = asRecord(saved.billing)
        this.state = {
          config, overrides: Object.fromEntries(Object.entries(overrides).filter(([, value]) => typeof value === 'boolean')) as Record<string, boolean>,
          requests, tokens: nonNegativeNumber(saved.tokens) ?? 0,
          billing: {
            chargedUsd: nonNegativeNumber(billing?.chargedUsd) ?? 0,
            goAllowanceUsd: nonNegativeNumber(billing?.goAllowanceUsd) ?? 0,
            unreportedRequests: Math.min(requests, nonNegativeNumber(billing?.unreportedRequests) ?? requests),
          },
        }
      }
    } catch { this.broken = true }
  }

  private update(next: State) {
    saveJson(this.file, next)
    const config = next.config
    const previous = this.state.config
    if (config !== previous) {
      const stopIncoming = (agent: string) => !translationEnabledFor(config, agent) || !config?.translateReplies ||
        config.replyLanguage !== previous?.replyLanguage || config.model !== previous?.model || config.baseUrl !== previous?.baseUrl || config.apiKey !== previous?.apiKey
      this.titles.cancelWhere(agent => !translationEnabledFor(config, agent) || !config?.keepTitleLanguage ||
        config.model !== previous?.model || config.baseUrl !== previous?.baseUrl || config.apiKey !== previous?.apiKey)
      for (const [agent, replies] of this.replies) {
        if (stopIncoming(agent) || config?.replyMode !== previous?.replyMode) replies.cancel()
      }
      this.questions.cancelWhere(stopIncoming)
      for (const [key, agent] of this.skipping) {
        if (!translationEnabledFor(config, agent)) this.skipping.delete(key)
      }
      for (const { agent, controller } of this.pending.values()) {
        if (!translationEnabledFor(config, agent)) controller.abort()
      }
    }
    this.state = next
    this.changed()
  }

  private active(agent: string, key: string) {
    return translationEnabledFor(this.state.config, agent) && this.state.overrides[key] !== false
  }

  private usageRecorder() {
    const generation = this.usageGeneration
    return ({ tokens, chargedUsd, goAllowanceUsd }: TranslationUsage) => {
      if (this.broken || generation !== this.usageGeneration) return
      const { billing, requests } = this.state
      this.update({ ...this.state, tokens: this.state.tokens + tokens, requests: requests + 1, billing: {
        chargedUsd: billing.chargedUsd + (chargedUsd ?? 0),
        goAllowanceUsd: billing.goAllowanceUsd + (goAllowanceUsd ?? 0),
        unreportedRequests: billing.unreportedRequests + (chargedUsd === undefined ? 1 : 0),
      } })
    }
  }

  async request(method: string, agent: string, p: Json, admin: boolean): Promise<TranslationSettings | string | string[]> {
    const thread = typeof p.threadId === 'string' ? p.threadId : ''
    const key = scopeKey(agent, thread)
    if (method === 'translation.skip') {
      if (!thread || typeof p.skip !== 'boolean') throw new TranslationError('无效的翻译选项')
      if (p.skip && this.active(agent, key)) this.skipping.set(key, agent)
      else this.skipping.delete(key)
      this.changed()
    } else if (method === 'translation.toggle') {
      if (typeof p.enabled !== 'boolean' && !(thread && p.enabled === null)) throw new TranslationError('无效的翻译选项')
      const config = this.state.config
      if (this.broken || !config) throw new TranslationError('请先在电脑上配置节点翻译服务')
      this.skipping.delete(key)
      const overrides = { ...this.state.overrides }
      if (thread) {
        if (p.enabled === false) {
          this.replies.get(agent)?.cancel(key)
          this.questions.cancelWhere((_agent, scope) => scope === key)
          this.titles.cancel(key)
        }
        if (p.enabled === null) delete overrides[key]
        else overrides[key] = p.enabled
        this.update({ ...this.state, overrides })
      } else this.update({ ...this.state, config: { ...config, enabled: p.enabled === true } })
    } else if (method === 'translation.cancel') {
      this.pending.get(key)?.controller.abort()
    } else if (method === 'translation.clear' && admin) {
      this.titles.cancelWhere(() => true)
      for (const replies of this.replies.values()) replies.cancel()
      this.questions.cancelWhere(() => true)
      for (const { controller } of this.pending.values()) controller.abort()
      this.skipping.clear()
      fs.rmSync(this.file, { force: true })
      this.state = emptyState
      this.usageGeneration++
      this.broken = false
      this.changed()
    } else if (method !== 'translation.read') {
      if (!admin) throw new TranslationError('请在节点本机或 SSH 连接中配置翻译服务')
      const next = configuration(method === 'translation.models' ? { ...p, model: 'list' } : p, this.state.config ?? defaults)
      if (method === 'translation.models') return models(next)
      if (method === 'translation.test') {
        const sample = next.language === 'Simplified Chinese' ? 'Check the login page. Do not modify the code yet.'
          : '检查登录页面，暂时不要修改代码。' // i18n-ignore: fixed translation sample
        return translate(next, sample, AbortSignal.timeout(10000), this.usageRecorder())
      }
      if (method !== 'translation.configure') throw new TranslationError('无效的翻译选项')
      this.update({ ...this.state, config: next })
      this.broken = false
    }
    const { config, overrides, requests, tokens, billing } = this.state
    const { apiKey, ...visible } = config ?? defaults
    const override = thread ? overrides[key] ?? null : null
    return { ...visible, override, configured: !!config, skipNext: this.skipping.has(key), hasKey: !!apiKey, canConfigure: admin, supportsAutomaticLanguage: true,
      ...(this.broken && { broken: true }), active: this.active(agent, key), pending: this.pending.has(key), requests, tokens, billing }
  }

  manualTitle(agent: string, threadId: string) {
    this.titles.cancel(scopeKey(agent, threadId))
  }

  response(agent: string, call: TranslationCall, result: unknown, emit: (msg: Json) => void = () => {}) {
    const key = scopeKey(agent, call.threadId)
    if (call.method === 'thread/delete') this.cancelIncoming(agent, key)
    this.history.response(agent, call, result, this.titles.record)
    if (call.method === 'thread/delete' || call.method === 'thread/name/set') return this.titles.remove(key)
    const config = this.state.config
    const data = asRecord(result)
    if (!data || !config?.keepTitleLanguage || !translationEnabledFor(config, agent)) return
    const decorate = (value: unknown) => {
      const thread = asRecord(value)
      const id = scalarText(thread?.id)
      if (!thread || !id || thread.ephemeral || thread.forkedFromId || !this.active(agent, scopeKey(agent, id))) return value
      const name = scalarText(thread.name)
      const preview = scalarText(thread.preview)
      if (call.method === 'thread/start') {
        if (!call.ephemeral && !name && !preview) this.titles.start(agent, id)
        return value
      }
      const field = name ? 'name' : 'preview'
      const raw = name || preview
      const title = this.titles.display(agent, id, raw, field, config, emit)
      return title === raw ? value : { ...thread, [field]: title }
    }
    if (call.method === 'thread/list' && Array.isArray(data.data)) data.data = data.data.map(decorate)
    if (data.thread) data.thread = decorate(data.thread)
  }

  private cancelIncoming(agent: string, key: string) {
    this.replies.get(agent)?.cancel(key)
    this.questions.cancelWhere((_agent, scope) => scope === key)
  }

  questionRequest(agent: string, msg: Json, publish: (translation: QuestionTranslation) => void) {
    if (msg.method !== USER_INPUT_METHOD) return
    const params = asRecord(msg.params)
    const threadId = scalarText(params?.threadId)
    const config = this.state.config
    if (!threadId || !config?.translateReplies) return
    const key = scopeKey(agent, threadId)
    if (!this.active(agent, key)) return
    const texts = questionTranslationTexts(parseUserInputQuestions(params))
    this.questions.start(agent, key, JSON.stringify([msg.id, params?.itemId]), texts, config, this.usageRecorder(), publish)
  }

  private translateAsyncQuestions(agent: string, threadId: string, items: unknown[], config: TranslationUpdate, emit: (msg: Json) => void) {
    if (!threadId) return
    const key = scopeKey(agent, threadId)
    if (!this.active(agent, key)) return
    for (const raw of items) {
      const item = asRecord(raw)
      if (item?.type !== 'agentMessage' || !Array.isArray(item.questions) || !item.questions.length || item.qingcodeQuestionTranslation) continue
      const itemId = scalarText(item.id)
      if (!itemId) continue
      const texts = questionTranslationTexts(parseAsyncQuestions(itemId, item.questions))
      if (this.history.question(key, itemId, texts)) continue
      this.questions.start(agent, key, itemId, texts, config, this.usageRecorder(), translation => {
        this.history.putQuestion(key, itemId, texts, translation)
        if (translation.length) emit({ method: QUESTION_TRANSLATION_METHOD, params: { threadId, itemId, translation } })
      })
    }
  }

  notification(agent: string, msg: Json, emit: (msg: Json) => void) {
    this.history.notification(agent, msg, this.titles.record)
    const config = this.state.config
    if (msg.method === 'thread/deleted' || msg.method === 'thread/name/updated') {
      const params = asRecord(msg.params)
      const id = scalarText(params?.threadId)
      if (!params || !id) return
      const key = scopeKey(agent, id)
      if (msg.method === 'thread/deleted') {
        this.cancelIncoming(agent, key)
        return this.titles.remove(key)
      }
      if (config?.keepTitleLanguage && this.active(agent, key) && typeof params.threadName === 'string') {
        const threadName = this.titles.display(agent, id, params.threadName, 'name', config, emit)
        msg.params = { ...params, threadName }
      }
      return
    }
    if (!config?.translateReplies || !translationEnabledFor(config, agent)) return
    if (msg.method === 'item/completed' || msg.method === 'turn/completed') {
      const params = asRecord(msg.params)
      const items = msg.method === 'item/completed' ? [params?.item] : asRecord(params?.turn)?.items
      if (Array.isArray(items)) this.translateAsyncQuestions(agent, scalarText(params?.threadId), items, config, emit)
    }
    if (config.replyMode === 'manual') return
    this.replyTranslator(agent).notification(agent, msg, config, key => this.active(agent, key), emit)
  }

  private replyTranslator(agent: string) {
    let replies = this.replies.get(agent)
    if (!replies) {
      replies = new ReplyTranslator(this.history, () => this.usageRecorder())
      this.replies.set(agent, replies)
    }
    return replies
  }

  translateReply(agent: string, params: Json, emit: (msg: Json) => void) {
    const { threadId, turnId, itemId, text } = params
    const config = this.state.config
    if (typeof threadId !== 'string' || !threadId || typeof turnId !== 'string' || !turnId ||
      typeof itemId !== 'string' || !itemId || typeof text !== 'string' || !text.trim() ||
      !config?.translateReplies || config.replyMode !== 'manual' || !this.active(agent, scopeKey(agent, threadId))) {
      throw new TranslationError('无效的翻译选项')
    }
    return { accepted: this.replyTranslator(agent).start(agent, threadId, { turnId, itemId, text }, config, emit) }
  }

  // Return synchronously when translation is off. The normal delivery path stays synchronous.
  prepare(agent: string, call: TranslationCall, params: Json, skipTranslation = false,
    onProgress?: (startedAt: number | null, translation?: OutgoingMessageTranslation, timeoutMs?: number) => void): Promise<Json> | undefined {
    const id = call.id
    const key = scopeKey(agent, call.threadId)
    if (!id || !call.threadId || /^[0-9a-f]{8}-5143-8/i.test(id)) return
    if (this.pending.has(key)) return Promise.reject(new TranslationError('上一条消息仍在翻译，请稍后重试'))
    if (skipTranslation) return
    if (this.broken) return Promise.reject(new TranslationError('节点翻译配置损坏，请重新配置'))
    const config = this.state.config
    if (!config || !this.active(agent, key)) return
    const source = messageBody(params.input)
    if (!source) return
    const asyncAnswer = source.body.trimStart().startsWith(ASYNC_QUESTION_REPLY_START)
    const masked = asyncAnswer
      ? protectAsyncAnswers(source.body, config.language, id => this.history.optionsForAnswer(key, id))
      : protect(source.body, config.language, source.skillNames)
    if (!masked) return
    if (this.skipping.delete(key)) {
      this.changed()
      return
    }
    const controller = new AbortController()
    this.pending.set(key, { agent, controller })
    this.changed()
    const timeoutMs = outgoingTranslationTimeout(masked.masked)
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let translating = false
    let completed: OutgoingMessageTranslation | undefined
    const run = async () => {
      let row = this.history.find(key, id)
      if (row && row.original !== source.body) throw new TranslationError('本次消息内容已改变，请重新发送')
      if (!row) {
        translating = true
        onProgress?.(Date.now(), undefined, timeoutMs)
        let sourceLanguage: string | undefined
        const detect = !asyncAnswer && config.keepTitleLanguage && call.method === 'turn/start' && this.titles.needsLanguage(key, masked.masked)
          ? (language: string) => { sourceLanguage = language }
          : undefined
        const result = await translate(config, masked.masked, controller.signal, this.usageRecorder(), key, asyncAnswer ? 'answers' : detect)
        controller.signal.throwIfAborted()
        const sent = masked.restore(result)
        if (sent === source.body || (config.language === AUTO_TRANSLATION_LANGUAGE && sent.trim() === source.body.trim())) return params
        row = { id, original: source.body, sent, model: config.model, language: config.language, ...(sourceLanguage && { sourceLanguage }) }
        this.history.put(key, row)
      }
      const text = row.sent + source.suffix
      const input = (params.input as unknown[]).map(part => part === source.part ? { ...source.part, text } : part)
      if (onProgress) completed = { text: visibleUserMessageText(input), language: row.language, model: row.model }
      return { ...params, input }
    }
    return run().finally(() => {
      clearTimeout(timer)
      this.pending.delete(key)
      if (translating || completed) onProgress?.(null, completed)
      this.changed()
    })
  }
}
