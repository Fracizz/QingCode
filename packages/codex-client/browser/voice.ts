import { getLocale, t } from '../../protocol/src/i18n'

// Web Speech 的识别接口在部分浏览器中仍使用前缀。只声明两端用到的能力。
type Recognition = {
  lang: string
  interimResults: boolean
  onresult: (event: { results: ArrayLike<{ 0: { transcript: string }; isFinal: boolean }> }) => void
  onerror: (event: { error: string }) => void
  onend: () => void
  start(): void
  stop(): void
  abort(): void
}
type Recognizer = new () => Recognition

export function dictationEngine() {
  if (typeof window === 'undefined' || !window.isSecureContext) return
  const host = window as Window & { SpeechRecognition?: Recognizer; webkitSpeechRecognition?: Recognizer }
  return host.SpeechRecognition ?? host.webkitSpeechRecognition
}

export type DictationState = { listening: boolean; text: string; error?: string }

export function listen(Engine: Recognizer, update: (state: DictationState) => void) {
  let active = true
  let finalText = ''
  let engine: Recognition | undefined
  const finish = (error?: string) => {
    if (!active) return
    active = false
    update({ listening: false, text: finalText, error })
  }
  const failed = t('语音识别不可用，请检查系统设置或改用键盘输入。')
  try {
    stopReading?.()
    engine = new Engine()
    engine.lang = getLocale() === 'zh' ? 'zh-CN' : 'en-US'
    engine.interimResults = true
    engine.onresult = ({ results }) => {
      if (!active) return
      const parts = Array.from(results)
      finalText = parts.filter((part) => part.isFinal).map((part) => part[0].transcript).join('').trim()
      update({ listening: true, text: parts.map((part) => part[0].transcript).join('') })
    }
    engine.onerror = ({ error }) => finish(error === 'not-allowed' || error === 'service-not-allowed'
      ? t('未获准使用麦克风或语音识别服务。')
      : error === 'no-speech' ? t('未识别到语音，请重试。') : failed)
    engine.onend = () => finish(finalText ? undefined : t('未识别到语音，请重试。'))
    update({ listening: true, text: '' })
    engine.start()
  } catch {
    finish(failed)
  }
  return {
    stop() {
      if (!active) return
      try { engine?.stop() } catch { finish(failed) }
    },
    cancel() {
      if (!active) return
      active = false
      // 先丢弃此轮回调，避免 abort 触发的迟到识别写入下一个会话。
      try { engine?.abort() } catch { /* 服务已停止 */ }
    },
  }
}

export function canReadAloud() {
  return typeof window !== 'undefined' && !!window.speechSynthesis && typeof window.SpeechSynthesisUtterance === 'function'
}

let stopReading: (() => void) | undefined

// 窗口内只朗读一条回复。限定本地语音，不把会话正文交给在线语音合成服务。
export function readAloud(text: string, ended: (error?: string) => void) {
  const speech = window.speechSynthesis
  const lang = /\p{Script=Han}/u.test(text) ? 'zh' : 'en'
  const voice = speech.getVoices().find((v) => v.localService && v.lang.toLowerCase().split(/[-_]/u)[0] === lang)
  if (!voice) {
    ended(t('未找到对应语言的本地朗读语音。'))
    return
  }
  stopReading?.()
  const chunks = text.trim().match(/[^。！？.!?\n]{1,180}[。！？.!?\n]*|[。！？.!?\n]+/gu) ?? []
  let index = 0
  const finish = (error?: string) => {
    if (stopReading !== stop) return
    stopReading = undefined
    ended(error)
  }
  const stop = () => {
    if (stopReading !== stop) return
    finish()
    speech.cancel()
  }
  const speak = () => {
    if (stopReading !== stop) return
    const part = chunks[index++]
    if (!part) return finish()
    const failure = () => finish(t('朗读失败，请检查本地语音设置。'))
    try {
      const utterance = new window.SpeechSynthesisUtterance(part)
      utterance.voice = voice
      utterance.lang = voice.lang
      utterance.onend = speak
      utterance.onerror = failure
      speech.speak(utterance)
    } catch {
      failure()
    }
  }
  stopReading = stop
  speak()
  return stop
}

// 追加到最新正文之后，保留引用、图片和既有草稿，不触发提交。
export function appendDictation(draft: string, text: string): string {
  return draft && !/\s$/u.test(draft) ? draft + '\n' + text : draft + text
}
