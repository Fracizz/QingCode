import {
  embeddedImageName, isTerminalChatSkill, isTerminalLiveText, orderReferencedImages, separateTerminalSkillArgs, splitUserText, stripImageNote, t, translateMessage, type ItemView, type UserInput, type TerminalChatController, type TerminalChatState,
} from '@qn/codex-client'
import { useLayoutEffect, useMemo, useRef, type RefObject } from 'react'
import type { ImageSupport } from '../composer/images'
import { lateRevisionConfirmation, type AddedImage } from '../composer/useMessageRevision'

type HistoryOptions = {
  state: TerminalChatState | null
  controller: RefObject<TerminalChatController | null>
  pending: RefObject<boolean>
  scope: string
  enabled: boolean
  /** 上传历史图片和编辑时新加的图片，返回目标机路径。未提供时带图消息不可编辑，也不能加图。 */
  uploadImages?: (files: File[]) => Promise<string[]>
  onSent: () => void
  onTerminal: () => void
  onError: (message: string | null) => void
}

type UserItem = Extract<ItemView, { kind: 'user' }>

// 终端发送的是文件路径，能否看图由 CLI 判断。
const IMAGE_SUPPORT: ImageSupport = { allowed: true, reason: null }

function canReplace(state: TerminalChatState | null, id: string) {
  return state?.canRewindTo || state?.returnedPromptId === id
}

/** 转录只保存图片内容，原文件可能已被清理，重发前还原成文件。扩展名以实际格式为准。 */
export function historyImageFiles(item: UserItem): File[] | null {
  const images = item.images ?? []
  const { images: names } = splitUserText(item.text, item.skills, images.length, item.imageNames)
  const files = images.flatMap((src, index) => {
    const match = /^data:image\/(png|jpeg|gif|webp);base64,([a-z\d+/=]+)$/iu.exec(src)
    if (!match) return []
    const format = match[1]!.toLowerCase()
    const stem = (names[index] ?? embeddedImageName(src, index)).replace(/\.[^.]*$/u, '') || 'image'
    try {
      const bytes = Uint8Array.from(atob(match[2]!), (character) => character.charCodeAt(0))
      return [new File([bytes], `${stem}.${format === 'jpeg' ? 'jpg' : format}`, { type: `image/${format}` })]
    } catch {
      return []
    }
  })
  return files.length === images.length ? files : null
}

/** 历史操作单独提交，不能消费主输入框的草稿、图片、引用或快捷标签。 */
export function useTerminalHistory(options: HistoryOptions) {
  const { state, enabled, scope } = options
  const history = state?.history
  const idle = enabled && !!state && !state.working && !state.sending && !state.blocked && !state.queueBusy
  const writable = idle && !!state.writable
  // 终端里有草稿时仍可打开编辑器，待输入框可回退后再提交。
  const canEdit = writable || (idle && !!state.canStashPrompt)
  const canUpload = !!options.uploadImages
  const latest = useRef(options)
  useLayoutEffect(() => { latest.current = options })
  return useMemo(() => {
    const submit = async (value: string, action: 'edit' | 'continue' | 'rewind', item?: UserItem, removed: readonly number[] = [],
      added: readonly AddedImage[] = []) => {
      const text = action === 'edit' ? separateTerminalSkillArgs(stripImageNote(value), latest.current.state?.skills) : value
      const { controller, pending, onError, uploadImages } = latest.current
      const images = [...item?.images?.filter((_, index) => !removed.includes(index)) ?? [], ...added.map(({ dataUrl }) => dataUrl)]
      let previews = images.length ? images : undefined
      const current = controller.current
      if (!(action === 'edit' ? canEdit : writable) || !current || pending.current || document.hidden) return false
      if (action === 'edit' && (!item || !canReplace(latest.current.state, item.id) || !current.resend)) return false
      // 与输入框同一套准入：普通正文，或当前 PTY 已发现的技能加参数。其余命令仍只能从输入框发起。
      if (action === 'edit' && !isTerminalLiveText(text, latest.current.state?.pathMessages) &&
        (previews || !isTerminalChatSkill(text, latest.current.state?.skills))) {
        onError(t('请在聊天输入框中单独发送命令或技能。'))
        return false
      }
      pending.current = true
      onError(null)
      try {
        const onLate = item && lateRevisionConfirmation(scope, item.id)
        let paths: string[] | undefined
        if (item && previews) {
          // 文件名按原消息的顺序对应，先还原全部图片再去掉已移除的。
          const kept = historyImageFiles(item)?.filter((_, index) => !removed.includes(index))
          // 新图片按正文里的标签命名，不沿用本机路径。
          let files = kept && [...kept, ...added.map(({ name, file }) => new File([file], name, { type: file.type }))]
          if (files) {
            // 改过正文后引用顺序可能变化，与输入框发送一样重新排图。
            const ordered = orderReferencedImages(text, files.map((file, index) => ({ name: file.name, file, preview: images[index]! })))
            files = ordered.map(({ file }) => file)
            previews = ordered.map(({ preview }) => preview)
          }
          try {
            paths = files && uploadImages ? await uploadImages(files) : undefined
          } catch (error) {
            if (controller.current === current) {
              onError(error instanceof Error && error.message ? translateMessage(error.message) : t('附件上传失败'))
            }
            return false
          }
          // 少传一张就会改变原意，宁可保留编辑稿。上传期间切走对话也不再发送。
          if (controller.current !== current) return false
          if (paths?.length !== previews.length) {
            onError(t('附件上传失败'))
            return false
          }
        }
        // 上传期间可能失去回退能力。编辑只走回退接口，普通发送仅用于继续或手动打开菜单。
        let sent
        if (action === 'edit') {
          if (!item || !canReplace(latest.current.state, item.id) || !current.resend) return false
          sent = await current.resend(item.id, text, paths, onLate, paths && previews)
        } else {
          sent = await current.send(text)
        }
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
        // 编辑器单独给出的正文不含附图编号，优先用带编号的完整正文，图片与文件名才能对应。
        onEdit: canEdit && history.editable.has(item.id) && (!item.images?.length || canUpload)
          ? (text: string, input: UserInput[], removed?: readonly number[], added?: readonly AddedImage[]) =>
            submit(input.find((entry) => entry.type === 'text')?.text ?? text, 'edit', item, removed, added) : undefined,
        imageSupport: canUpload ? IMAGE_SUPPORT : undefined,
        editNote: canReplace(state, item.id)
          ? { text: t('这条消息及之后的对话将被替换，已改动的文件保持不变。') }
          : { blocked: true, text: t('当前终端无法自动回退。请检查终端输入框是否为空，以及 Claude Code 是否支持回退。') },
        continueAction: item.id === history.interruptedUserId ? continueAction : undefined,
      }
    }
    return {
      message,
      continueAction,
      rewind: writable && state?.rewindPicker ? () => { void submit('/rewind', 'rewind') } : undefined,
    }
  }, [history, scope, writable, canEdit, canUpload, enabled, state?.working, state?.rewindPicker, state?.canRewindTo, state?.returnedPromptId, state?.submission, state?.canRetry, state?.sending, state?.skills])
}
