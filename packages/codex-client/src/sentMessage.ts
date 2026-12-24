import type { AnsweredQuestion } from '../../protocol/src/asyncQuestions'
import { isTerminalChatSkill, type TerminalChatSkill } from '../../protocol/src/terminalChat'
import { formatSkillText } from './userText'

type SentMessagePart = { kind: 'text'; text: string } | { kind: 'answer' | 'annotation'; quote: string; text: string }

const isQuoteLine = (line: string) => line === '>' || line.startsWith('> ')

/** 异步回答保留问题与答案的对应关系，历史引用按 §12 的纯文本格式识别。 */
export function sentMessageParts(text: string, skills: readonly string[], answers?: readonly AnsweredQuestion[]): SentMessagePart[] {
  if (answers?.length) return answers.map(({ question, answer }) => ({ kind: 'answer', quote: question, text: answer }))
  const formatted = formatSkillText(text, skills)
  if (!text.startsWith('> ') || !text.slice(2).split(/\r?\n/, 1)[0]?.trim()) return [{ kind: 'text', text: formatted }]

  const parts: SentMessagePart[] = []
  // 缺少原文标记的旧技能仍排在引用之前。
  const skillPrefix = formatted.slice(0, formatted.length - text.length).trimEnd()
  if (skillPrefix) parts.push({ kind: 'text', text: skillPrefix })

  const lines = text.split(/\r\n?|\n/)
  let index = 0
  while (index < lines.length && isQuoteLine(lines[index]!)) {
    const quote: string[] = []
    while (index < lines.length && isQuoteLine(lines[index]!)) quote.push(lines[index++]!.slice(2))
    const start = index
    // 历史格式用空行隔开正文，紧随引用的段落是评论。
    while (index < lines.length && lines[index]!.trim()) index += 1
    parts.push({ kind: 'annotation', quote: quote.join('\n'), text: lines.slice(start, index).join('\n') })
    while (index < lines.length && !lines[index]!.trim()) index += 1
  }
  if (index < lines.length) parts.push({ kind: 'text', text: lines.slice(index).join('\n') })
  return parts
}

export type DraftQuote = { quote: string; comment: string }

const SKILL_LEAD = /^([/$])([\p{L}\p{N}_.:-]+)(?:\s+|$)/u

/**
 * 编辑已发送消息时把开头的引用拆成卡片，编辑器只放剩余正文（含技能前缀），
 * 避免用户在输入框里看到并误改 "> " 标记。
 */
export function splitDraftQuotes(text: string, skills: readonly string[]): { quotes: DraftQuote[]; body: string } {
  const quotes: DraftQuote[] = []
  let rest = ''
  for (const part of sentMessageParts(text, [])) {
    if (part.kind === 'annotation') quotes.push({ quote: part.quote, comment: part.text })
    else if (part.kind === 'text') rest = part.text
  }
  if (quotes.length === 0) return { quotes, body: formatSkillText(text, skills).replace(/\r\n?/g, '\n') }
  return { quotes, body: formatSkillText(rest, skills).replace(/\r\n?/g, '\n') }
}

/** 按 §12 的纯文本格式拼回引用；开头的技能命令仍排在引用之前，命令才会被识别。 */
export function joinDraftQuotes(quotes: readonly DraftQuote[], body: string, skills: readonly string[]): string {
  const blocks = quotes.flatMap(({ quote, comment }) => {
    const lines = quote.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
    if (!lines.trim()) return []
    const block = lines.split('\n').map((line) => `> ${line}`).join('\n')
    return [comment.trim() ? `${block}\n${comment.trim()}` : block]
  })
  if (blocks.length === 0) return body
  let rest = body
  const lead: string[] = []
  for (let match = SKILL_LEAD.exec(rest); match && skills.includes(match[2]!); match = SKILL_LEAD.exec(rest)) {
    lead.push(`${match[1]}${match[2]}`)
    rest = rest.slice(match[0].length)
  }
  const prefix = blocks.join('\n\n')
  const message = rest.trim() ? `${prefix}\n\n${rest.trim()}` : prefix
  return [...lead, message].join(' ')
}

/**
 * 终端聊天的技能调用，不是当前可用的技能时返回 undefined。
 * 引用接在参数后面：CLI 只识别开头的 /技能名，按位置取参数的技能也不会把引文当成第一个参数。
 */
export function terminalSkillMessage(body: string, quotes: readonly DraftQuote[], skills: readonly TerminalChatSkill[] | undefined): string | undefined {
  if (!isTerminalChatSkill(body, skills)) return undefined
  const quoted = joinDraftQuotes(quotes, '', [])
  if (!quoted) return body
  const message = `${body.trim()}${/\s/u.test(body.trim()) ? '\n\n' : ' '}${quoted}`
  // 旧服务的技能只接受单行参数，放不下引用时不能当技能提交。
  return isTerminalChatSkill(message, skills) ? message : undefined
}

/** 只识别成对的行内反引号，让引用中的路径、标识符易读，保留其他文字原样。 */
export function splitSentInlineCode(text: string): { text: string; code?: true }[] {
  const parts: { text: string; code?: true }[] = []
  let offset = 0
  for (const match of text.matchAll(/(?<![\\\x60])(\x60+)(?!\x60)([^\r\n]+?)(?<!\x60)\1(?!\x60)/g)) {
    if (offset < match.index) parts.push({ text: text.slice(offset, match.index) })
    parts.push({ text: match[2]!, code: true })
    offset = match.index + match[0].length
  }
  if (offset < text.length) parts.push({ text: text.slice(offset) })
  return parts
}
