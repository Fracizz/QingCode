import { LIMIT_CONTINUATION_PROMPT, type LimitContinuation } from '../../protocol/src/schedule'
import { getLocale, t } from '../../protocol/src/i18n'

export function continuationTime(at: number): string {
  return new Intl.DateTimeFormat(getLocale() === 'en' ? 'en-US' : 'zh-CN', { dateStyle: 'short', timeStyle: 'medium' }).format(at)
}

export function continuationConfirmation(at: number): string {
  return t('预计在 {time} 发送「{message}」，将消耗你的 Agent 额度。', {
    time: continuationTime(at), message: LIMIT_CONTINUATION_PROMPT,
  })
}

export function continuationStatus(record: LimitContinuation, now: number): string {
  switch (record.status) {
    case 'available':
      return record.resetsAt === null
        ? t('Agent 未提供额度重置时间')
        : t('额度预计于 {time} 恢复', { time: continuationTime(record.resetsAt) })
    case 'scheduled': {
      const seconds = Math.max(0, Math.ceil(((record.sendAt ?? now) - now) / 1000))
      if (!seconds) return t('等待空闲后发送')
      const hours = Math.floor(seconds / 3600)
      const minutes = Math.floor((seconds % 3600) / 60)
      const remaining = [hours, minutes, seconds % 60].map((value) => String(value).padStart(2, '0')).join(':')
      return t('将在 {remaining} 后发送「{message}」', { remaining, message: LIMIT_CONTINUATION_PROMPT })
    }
    case 'sending': return t('正在发送「{message}」…', { message: LIMIT_CONTINUATION_PROMPT })
    case 'sent': return t('已发送「{message}」', { message: LIMIT_CONTINUATION_PROMPT })
    case 'cancelled': return t('已取消重置后继续')
    case 'missed': return t('已错过重置后继续')
    case 'failed': return record.resetsAt === null ? t('重置后继续未能完成')
      : t('重置后继续未能完成，额度预计于 {time} 恢复', { time: continuationTime(record.resetsAt) })
    case 'unknown': return t('请查看对话确认「{message}」是否已发送', { message: LIMIT_CONTINUATION_PROMPT })
  }
}
