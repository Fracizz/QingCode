import { asyncQuestionId, encodeAsyncQuestionReply, parseAsyncQuestionReply, type AnsweredQuestion } from '../../protocol/src/asyncQuestions'
import type { OutgoingMessageTranslation } from '../../protocol/src/translation'
import { parseUserInputQuestions, type UserInputQuestion } from './userInput'
import type { ApprovalView, ItemView } from './conversationState'

export { parseAsyncQuestionReply }

const FIELD_BYTES = 512
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

export function parseAsyncQuestions(itemId: string, value: unknown): UserInputQuestion[] {
  if (!Array.isArray(value)) return []
  return parseUserInputQuestions({
    questions: value.map((entry: unknown, index) => {
      if (!entry || typeof entry !== 'object' || !('title' in entry) || typeof entry.title !== 'string' || !entry.title.trim()) return null
      const options = 'options' in entry && Array.isArray(entry.options) ? entry.options : []
      return {
        id: asyncQuestionId(itemId, index),
        question: entry.title,
        isOther: true,
        options: [...new Set(options)].map((label) => ({ label })),
      }
    }),
  })
}

/**
 * Codex CLI 的异步答案随普通用户输入发送，问题标识由消息 ID 与题目位置组成。
 * https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/context-fragments/src/answered_question.rs
 */
export function asyncQuestionReply(questions: readonly UserInputQuestion[], answers: Record<string, string[]>): string {
  const replies: AnsweredQuestion[] = []
  for (const { id, question } of questions) {
    const answer = answers[id]?.join('\n').trim()
    if (!answer) continue
    const title = decoder.decode(encoder.encode(question).subarray(0, FIELD_BYTES), { stream: true }).replace(/[\r\n]/g, ' ')
    decoder.decode()
    replies.push({ questionItemId: id, question: title, answer })
  }
  if (!replies.length) return ''
  if (replies.some(({ questionItemId }) => encoder.encode(questionItemId).length > FIELD_BYTES)) return formatAsyncQuestionReplies(replies)
  return encodeAsyncQuestionReply(replies)
}

export function formatAsyncQuestionReplies(replies: readonly AnsweredQuestion[]): string {
  return replies.map(({ question, answer }) => `> ${question}\n\n${answer}`).join('\n\n')
}

export function displayAsyncQuestionReply(text: string): string {
  const replies = parseAsyncQuestionReply(text)
  return replies ? formatAsyncQuestionReplies(replies) : text
}

export function displayOutgoingTranslation(translation: OutgoingMessageTranslation) {
  const answeredQuestions = parseAsyncQuestionReply(translation.text)
  return answeredQuestions
    ? { ...translation, text: formatAsyncQuestionReplies(answeredQuestions), answeredQuestions }
    : translation
}

/** accepted 是 pending 中 Agent 已受理的部分，dismissed 是用户关闭的题。 */
export function asyncQuestionAnswerState(
  items: readonly ItemView[], queue?: readonly { text: string }[], dismissed: readonly string[] = [],
) {
  const answered = new Set(dismissed)
  const pending = new Set<string>()
  const accepted = new Set<string>()
  let asked: string[] = []
  for (const item of items) {
    if (item.kind === 'agent') {
      for (const { id } of item.asyncQuestions ?? []) asked.push(id)
      continue
    }
    if (item.kind !== 'user' || item.sendError) continue
    // 用户改发普通消息即跳过了此前未答的题，与目标机的待处理记录一致，不再显示答题卡。
    if (!item.answeredQuestions) {
      if (item.pending) continue
      for (const id of asked) answered.add(id)
      asked = []
      continue
    }
    const ids = item.pending ? pending : answered
    for (const { questionItemId } of item.answeredQuestions) {
      ids.add(questionItemId)
      if (item.pending && item.accepted) accepted.add(questionItemId)
    }
  }
  for (const { text } of queue ?? []) {
    for (const reply of parseAsyncQuestionReply(text) ?? []) pending.add(reply.questionItemId)
  }
  return { answered, pending, accepted }
}

export type QueuedAnswer = { id: string | number; text: string; error?: unknown; sending?: boolean; saving?: boolean }

/** 同步请求按请求提交，异步题按原消息成组提交。计数口径与 thread.attention 一致。 */
export function chatQuestions(
  requests: readonly ApprovalView[], items: readonly ItemView[], queue?: readonly QueuedAnswer[],
  dismissed?: readonly string[],
) {
  const groups: QuestionGroup[] = []
  // Codex 要到下一次请求模型前才读取引导，回显可能晚几分钟。受理后就收起，未送达时再恢复。
  const settling: QuestionGroup[] = []
  for (const request of requests) {
    if (request.questions?.length) groups.push({
      key: JSON.stringify(['request', request.requestId, request.itemId]), request, questions: request.questions,
    })
  }
  const outstandingIds: string[] = []
  if (items.some((item) => item.kind === 'agent' && item.asyncQuestions?.length)) {
    const { answered, pending, accepted } = asyncQuestionAnswerState(items, queue, dismissed)
    // 队首暂停后，排在后面的答案也不会自动送出。
    const stopped = queue?.filter((item) => (item.error || queue[0]?.error) && !item.sending && !item.saving)
      .map(({ id, text }) => ({ id, replies: parseAsyncQuestionReply(text) ?? [] })) ?? []
    for (const item of items) {
      if (item.kind !== 'agent') continue
      const questions = item.asyncQuestions?.filter(({ id }) => !answered.has(id))
      if (!questions?.length) continue
      const kept = stopped.filter(({ replies }) => replies.some(({ questionItemId }) => questions.some(({ id }) => id === questionItemId)))
      const submitting = !kept.length && questions.some(({ id }) => pending.has(id))
      for (const { id } of questions) if (!pending.has(id)) outstandingIds.push(id)
      const target = questions.every(({ id }) => accepted.has(id)) ? settling : groups
      target.push({
        key: JSON.stringify(['message', item.id]), itemId: item.id, questions, submitting,
        questionTranslation: item.questionTranslation,
        ...(kept.length ? { retained: {
          queueIds: kept.map(({ id }) => id),
          answers: Object.fromEntries(kept.flatMap(({ replies }) => replies.map(({ questionItemId, answer }) => [questionItemId, answer]))),
        } } : {}),
      })
    }
  }
  const tracked = [...groups, ...settling].reduce((count, group) => count + (group.request ? 1 : group.questions.length), 0)
  return { groups, settling, outstanding: outstandingIds.length, outstandingIds, tracked }
}

export type QuestionGroup = {
  key: string
  request?: ApprovalView
  itemId?: string
  questions: UserInputQuestion[]
  questionTranslation?: Extract<ItemView, { kind: 'agent' }>['questionTranslation']
  submitting?: boolean
  /** 答案停在暂停的队列里，可以修改后重新提交，替换原排队项。 */
  retained?: { queueIds: QueuedAnswer['id'][]; answers: Record<string, string> }
}
