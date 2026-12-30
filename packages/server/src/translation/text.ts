import { randomUUID } from 'node:crypto'
import { parseAsyncQuestionReply, withoutAgentToolGuide, withoutProjectToolGuide } from '@qn/protocol'
import { stripUserAttachmentNotes } from '../../../codex-client/src/userText'
import { asRecord, type Json } from '../agentV2'
import { TranslationError } from './provider'

// Only the user's prose goes to the provider. Adapter notes remain in their original position.
export function messageBody(input: unknown): { part: Json; body: string; suffix: string } | undefined {
  if (!Array.isArray(input)) return
  const parts = input.filter(entry => {
    const part = asRecord(entry)
    if (part?.type !== 'text' || typeof part.text !== 'string') return false
    // A side-chat excerpt can be supplied as a separate Markdown quote.
    return part.text.split('\n').some(line => line.trim() && !line.trimStart().startsWith('>'))
  })
  if (parts.length !== 1) return
  const part = asRecord(parts[0])!
  if (typeof part.text !== 'string' || (Array.isArray(part.text_elements) && part.text_elements.length)) return
  const body = stripUserAttachmentNotes(withoutAgentToolGuide(withoutProjectToolGuide(part.text))).trimEnd()
  if (!part.text.startsWith(body) || !body.trim() || /^\s*\/[\w:-]+(?:\s|$)/.test(body) || parseAsyncQuestionReply(body)) return
  return { part, body, suffix: part.text.slice(body.length) }
}

const literals = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`|^[ \t]*>[^\n]*|https?:\/\/[^\s<>，。！？]+|(?:[A-Za-z]:\\|(?:\.{0,2}\/|~\/))[\w./\\-]+|(?<![\w.-])[\w.-]+(?:\/[\w./-]+|\.[a-zA-Z0-9_.-]+)|\b(?:pnpm|npm|yarn|git|docker|kubectl|cargo|pytest)\s+[\w:.-]+(?:\s+--?[\w=-]+)*|\b\w+_\w+\b|[#$@][\w./-]+|--[\w-]+|「[^」]*」|“[^”]*”|"[^"\n]*"|\b\d+(?:\.\d+)*\b/gm

export function protect(body: string, language: string) {
  const fragments: string[] = []
  const prefix = 'QC' + randomUUID().slice(0, 8) + '_'
  const masked = body.replace(literals, value => prefix + (fragments.push(value) - 1))
  const pattern = new RegExp(prefix + '\\d+', 'g')
  const prose = masked.replace(pattern, '')
  if (language === 'Simplified Chinese' && /\p{Script=Han}/u.test(prose) &&
    !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[a-z]{2,}\s+[a-z]{2,}/iu.test(prose)) return
  if (!/\p{L}/u.test(prose) || (/^(english|en|英语)$/i.test(language) && !/[^\u0000-\u024f\p{P}\p{S}\s]/u.test(prose))) return
  return {
    masked,
    restore(result: string) {
      let next = 0
      const restored = result.replace(pattern, token => {
        if (token !== prefix + next || next >= fragments.length) throw new TranslationError('译文中的受保护内容已变化')
        return fragments[next++]!
      })
      if (next !== fragments.length || restored.includes(prefix)) throw new TranslationError('译文缺少受保护的内容')
      return restored
    },
  }
}
