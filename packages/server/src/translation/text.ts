import { randomUUID } from 'node:crypto'
import { encodeAsyncQuestionReply, parseAsyncQuestionReply, withoutAgentToolGuide, withoutProjectToolGuide } from '@qn/protocol'
import { stripUserAttachmentNotes } from '../../../codex-client/src/userText'
import { asRecord, type Json } from '../agentV2'
import { TranslationError } from './provider'

// Only the user's prose goes to the provider. Adapter notes remain in their original position.
export function messageBody(input: unknown): { part: Json; body: string; suffix: string; skillNames: string[] } | undefined {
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
  if (!part.text.startsWith(body) || !body.trim()) return
  const skillNames = input.flatMap(entry => {
    const skill = asRecord(entry)
    return skill?.type === 'skill' && typeof skill.name === 'string' && skill.name &&
      typeof skill.path === 'string' && skill.path ? [skill.name] : []
  })
  const slashName = /^\s*\/([\w:-]+)(?=\s|$)/.exec(body)?.[1]
  if (slashName && !skillNames.includes(slashName)) return
  return { part, body, suffix: part.text.slice(body.length), skillNames }
}

const literals = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`|^[ \t]*>[^\n]*|https?:\/\/[^\s<>，。！？]+|(?:[A-Za-z]:\\|(?:\.{0,2}\/|~\/))[\w./\\-]+|(?<![\w.-])[\w.-]+(?:\/[\w./-]+|\.[a-zA-Z0-9_.-]+)|\b(?:pnpm|npm|yarn|git|docker|kubectl|cargo|pytest)\s+[\w:.-]+(?:\s+--?[\w=-]+)*|\b\w+_\w+\b|[#$@][\w./-]+|--[\w-]+|「[^」]*」|“[^”]*”|"[^"\n]*"|\b\d+(?:\.\d+)*\b/gm

// An ASCII URL followed by Han text after a numeric query value is commonly pasted without a space.
// Keep explicitly delimited URLs and other internationalized URLs intact.
const numericUrlProse = /^https?:\/\/[!-~]+[?&][\w.%~-]+=\d+(\p{Script=Han}+)$/u

// Chinese prose often names English products. Skip it unless English carries much of the text.
function mostlyChinese(prose: string) {
  const han = prose.match(/\p{Script=Han}/gu)?.length ?? 0
  const words = prose.match(/[a-z]{2,}/gi)?.length ?? 0
  return han > words && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|(?:[a-z]{2,}\s+){4}[a-z]{2,}/iu.test(prose)
}

export function protect(body: string, language: string, skillNames: readonly string[] = []) {
  const fragments: string[] = []
  const prefix = 'QC' + randomUUID().slice(0, 8) + '_'
  const skillPattern = skillNames.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const skill = skillPattern ? `(?<!\\S)[/$](?:${skillPattern})(?!\\S)|` : ''
  // Take digits that touch a literal along with it, or they would read as part of the placeholder number.
  const literalPattern = new RegExp(`(?:${skill}${literals.source})\\d*`, literals.flags)
  const masked = body.replace(literalPattern, (value: string, offset: number) => {
    const prose = numericUrlProse.exec(value)?.[1]
    const leading = body.slice(Math.max(0, offset - 2), offset)
    if (prose && !leading.endsWith('<') && leading !== '](') {
      return prefix + (fragments.push(value.slice(0, -prose.length)) - 1) + prose
    }
    return prefix + (fragments.push(value) - 1)
  })
  const pattern = new RegExp(prefix + '\\d+', 'g')
  const prose = masked.replace(pattern, '')
  if (language === 'Simplified Chinese' && mostlyChinese(prose)) return
  if (!/\p{L}/u.test(prose) || (/^(english|en|英语)$/i.test(language) && !/[^\u0000-\u024f\p{P}\p{S}\s]/u.test(prose))) return
  return {
    masked,
    restore(result: string) {
      // Chinese and English order clauses differently, so a placeholder may move but must appear exactly once.
      const used = new Set<string>()
      const restored = result.replace(pattern, token => {
        const fragment = fragments[Number(token.slice(prefix.length))]
        if (fragment === undefined || used.has(token)) throw new TranslationError('译文中的受保护内容已变化')
        used.add(token)
        return fragment
      })
      if (used.size !== fragments.length || restored.includes(prefix)) throw new TranslationError('译文缺少受保护的内容')
      return restored
    },
  }
}

export function protectAsyncAnswers(body: string, language: string, optionsFor: (id: string) => ReadonlySet<string> | undefined) {
  const replies = parseAsyncQuestionReply(body)
  if (!replies) return
  const fields = replies.flatMap(({ questionItemId, answer }, index) => {
    const options = optionsFor(questionItemId)
    if (!options || options.has(answer.trim())) return []
    const source = protect(answer, language)
    return source ? [{ key: `A${index}`, index, source }] : []
  })
  if (!fields.length) return

  return {
    masked: JSON.stringify(Object.fromEntries(fields.map(({ key, source }) => [key, source.masked]))),
    restore(result: string) {
      let output: Json | null
      try { output = asRecord(JSON.parse(result)) }
      catch { throw new TranslationError('翻译服务返回无效数据') }
      if (!output || Object.keys(output).length !== fields.length) throw new TranslationError('翻译服务返回无效数据')
      const translated = replies.slice()
      for (const { key, index, source } of fields) {
        const value = output[key]
        if (typeof value !== 'string' || !value.trim()) throw new TranslationError('翻译服务返回无效数据')
        translated[index] = { ...replies[index]!, answer: source.restore(value.trim()) }
      }
      return fields.some(({ index }) => translated[index]!.answer !== replies[index]!.answer)
        ? encodeAsyncQuestionReply(translated) : body
    },
  }
}
