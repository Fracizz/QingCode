import { t } from '../../protocol/src/i18n'

/** 超过这个长度的回复只带开头，全文仍在同一对话的上下文里。 */
export const REPLY_FULL_LENGTH = 600
export const REPLY_OPENING_LENGTH = 300

// 首行标记随正文发给模型，也用来识别回复：草稿、队列和历史都只保存引用文字，标记不会丢。
const FULL_MARK = '回复你之前的这条消息：' // i18n-ignore: 随消息发给模型
const OPENING_MARK = '回复你之前的这条消息（较长，以下只是开头）：' // i18n-ignore: 随消息发给模型

/** 把整条 Agent 回复转成引用文字；没有正文时返回空串。 */
export function replyQuote(text: string): string {
  const body = text.replace(/\r\n?/g, '\n').trim()
  if (!body) return ''
  if (body.length <= REPLY_FULL_LENGTH) return `${FULL_MARK}\n${body}`
  // 截断点落在表情等代理对中间时少取一个，避免发出乱码。
  const opening = body.slice(0, REPLY_OPENING_LENGTH).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
  return `${OPENING_MARK}\n${opening}`
}

export type QuoteView = {
  reply: boolean
  label: string
  /** 显示用的引用文字，截断的回复以省略号结尾。 */
  text: string
  /** 原消息中的连续文字，用于在对话里查找原文。 */
  source: string
}

/** 引用卡片的标题与正文，回复不显示发给模型的首行标记。 */
export function quoteView(quote: string): QuoteView {
  for (const mark of [FULL_MARK, OPENING_MARK]) {
    if (!quote.startsWith(`${mark}\n`)) continue
    const source = quote.slice(mark.length + 1)
    return { reply: true, label: t('回复'), text: mark === OPENING_MARK ? `${source}…` : source, source }
  }
  return { reply: false, label: t('引用原文'), text: quote, source: quote }
}

/** 一次只回复一条消息：新的回复替换旧的，划词引用照常累加。 */
export function addDraftQuote<T extends { quote: string }>(quotes: readonly T[], added: T): T[] {
  const kept = quoteView(added.quote).reply ? quotes.filter(({ quote }) => !quoteView(quote).reply) : quotes
  return [...kept, added]
}
