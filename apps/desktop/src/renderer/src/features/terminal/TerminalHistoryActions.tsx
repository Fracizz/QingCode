import {
  isTerminalChatSkill, isTerminalLiveText, t, type ItemView, type TerminalChatController, type TerminalChatState,
} from '@qn/codex-client'
import { useLayoutEffect, useMemo, useRef, type RefObject } from 'react'
import { lateRevisionConfirmation } from '../composer/useMessageRevision'

type HistoryOptions = {
  state: TerminalChatState | null
  controller: RefObject<TerminalChatController | null>
  pending: RefObject<boolean>
  scope: string
  enabled: boolean
  onSent: () => void
  onTerminal: () => void
  onError: (message: string | null) => void
}

/** 历史操作单独提交，不能消费主输入框的草稿、图片、引用或快捷标签。 */
export function useTerminalHistory(options: HistoryOptions) {
  const { state, enabled, scope } = options
  const history = state?.history
  const writable = enabled && !!state?.writable && !state.working && !state.sending && !state.blocked && !state.queueBusy
  const latest = useRef(options)
  useLayoutEffect(() => { latest.current = options })
  return useMemo(() => {
    const submit = async (text: string, action: 'edit' | 'continue' | 'rewind', itemId?: string) => {
      const { controller, pending, onError } = latest.current
      const current = controller.current
      if (!writable || !current || pending.current || document.hidden) return false
      // 与输入框同一套准入：普通正文，或当前 PTY 已发现的技能加单行参数。其余命令仍只能从输入框发起。
      if (action === 'edit' && !isTerminalLiveText(text, latest.current.state?.pathMessages) && !isTerminalChatSkill(text, latest.current.state?.skills)) {
        onError(t('请在聊天输入框中单独发送命令或技能。'))
        return false
      }
      pending.current = true
      onError(null)
      try {
        const sent = itemId
          ? await current.send(text, undefined, lateRevisionConfirmation(scope, itemId))
          : await current.send(text)
        if (sent && controller.current === current && latest.current.enabled) {
          if (action === 'rewind') latest.current.onTerminal()
          else latest.current.onSent()
        }
        return sent
      } catch {
        if (controller.current === current) onError(t('发送失败'))
        return false
      } finally {
        pending.current = false
      }
    }
    const continueAction = history?.interruptedUserId && !state?.working ? {
      disabled: !writable, onClick: () => { void submit(t('继续'), 'continue') },
    } : undefined
    // 发送失败的气泡可原样重发，与输入框草稿互不影响；成功后由原发送的回执清除同一份草稿。
    const retry = async (id: string) => {
      const { controller, pending, onError } = latest.current
      const current = controller.current
      if (!current?.retry || pending.current || document.hidden) return
      pending.current = true
      onError(null)
      try {
        if (await current.retry(id) && controller.current === current && latest.current.enabled) latest.current.onSent()
      } catch {
        if (controller.current === current) onError(t('发送失败'))
      } finally {
        pending.current = false
      }
    }
    const message = (item: ItemView) => {
      const retryAction = item.kind === 'user' && item.sendError === 'failed' && state?.submission?.item.id === item.id
        ? { disabled: !enabled || !state.canRetry || !!state.sending, onClick: () => { void retry(item.id) } } : undefined
      if (item.kind !== 'user' || !history) return retryAction ? { retryAction } : {}
      return {
        retryAction,
        revisionScope: scope,
        onEdit: writable && history.editable.has(item.id) ? (text: string) => submit(text, 'edit', item.id) : undefined,
        editNote: t('修改后的消息将在当前对话开启新一轮。'),
        continueAction: item.id === history.interruptedUserId ? continueAction : undefined,
      }
    }
    return {
      message,
      continueAction,
      rewind: writable && state?.rewindPicker ? () => { void submit('/rewind', 'rewind') } : undefined,
    }
  }, [history, scope, writable, enabled, state?.working, state?.rewindPicker, state?.submission, state?.canRetry, state?.sending, state?.skills])
}
