import { appendImageNote } from './attachmentText'
import { basename } from './fileLocations'
import { t } from '../../protocol/src/i18n'
import type { TerminalQueueItem, TerminalQueueSnapshot } from '../../protocol/src/terminalChat'
import type { TerminalChatRpc, TerminalChatState } from './terminalChat'

type Binding = { termId: string; sessionId: string }
type Submit = (text: string, options: { images: string[]; turn?: string; onLateConfirmation: () => void }) => Promise<boolean>

export function isQueueMessage(text: string, images: readonly string[] = []) {
  return (!!text.trim() || !!images.length) && !/^[\s\p{Cf}]*[!/]/u.test(text)
}

// 队列内容归终端，只有本次显式排队的可见控制器持有自动发送资格。其他设备或重连只读回暂停的副本。
export class ChatQueue {
  private snapshot?: TerminalQueueSnapshot
  private items: TerminalQueueItem[] = []
  private pending = false
  private epoch = 0
  private editing?: { version: string; turn?: string; epoch: number }
  private serial = 0
  turn?: string

  constructor(
    private readonly rpc: TerminalChatRpc,
    private readonly binding: Binding,
    private readonly update: (patch: Partial<TerminalChatState>) => void,
    private readonly active: () => boolean,
  ) {}

  get busy() { return this.pending || !!this.snapshot?.busy }
  get version() { return this.snapshot?.version ?? String(this.serial) }

  pause() {
    this.epoch++
    if (!this.turn) return
    this.turn = undefined
    this.update({ queuePaused: !!this.items.length })
  }

  observe(next: TerminalQueueSnapshot | undefined, atRead: string) {
    if (!this.rpc.queue || !next || this.pending || atRead !== this.version || next.version === this.snapshot?.version) return
    this.pause()
    this.apply(next.items, next)
  }

  private apply(items: TerminalQueueItem[], snapshot?: TerminalQueueSnapshot, turn?: string) {
    this.snapshot = snapshot
    this.items = items
    this.turn = items.length ? turn : undefined
    this.serial++
    this.update({ queued: items.map((item) => item.text), queueItems: items, queueVersion: this.version,
      queuePaused: !!items.length && !this.turn, queueBusy: this.busy, queueError: undefined })
  }

  private failed() {
    this.pause()
    this.update({ queueError: t('队列未同步，请检查连接和最新队列后再操作。') })
    return false
  }

  replace(items: TerminalQueueItem[], version: string, turn = this.turn): boolean | Promise<boolean> {
    if (this.busy || !this.active() || version !== this.version) return false
    if (items.some(({ text, images }) => !isQueueMessage(text, images))) return false
    if (items.length > 64 || items.reduce((n, row) => n + row.images.length, 0) > 50 ||
        new TextEncoder().encode(JSON.stringify(items)).length > 1024 * 1024 - 512) {
      this.update({ queueError: t('队列过长，请缩短正文或减少附件。') })
      return false
    }
    if (!this.snapshot || !this.rpc.queue) {
      this.apply(items, undefined, turn)
      return true
    }
    const epoch = this.epoch
    this.pending = true
    this.update({ queueBusy: true })
    return this.rpc.queue({ ...this.binding, version, action: 'replace', items }).then((next) => {
      this.apply(next.items, next, epoch === this.epoch && this.active() ? turn : undefined)
      return true
    }).catch(() => this.failed()).finally(() => {
      this.pending = false
      this.update({ queueBusy: this.busy })
    })
  }

  async beginEdit(version: string) {
    if (version !== this.version || this.busy) return
    const turn = this.turn
    this.pause()
    const epoch = this.epoch
    if (!await this.replace(this.items, version)) return
    this.editing = { version: this.version, turn, epoch }
    return this.version
  }

  finishEdit(items: TerminalQueueItem[] | undefined, version: string, currentTurn?: string) {
    const edit = this.editing
    if (!edit || edit.version !== version || this.version !== version) return false
    // 仅恢复本端亲自排队的原轮。编辑期间若已完成、中断、切换视图或被其他客户端修改，保持暂停。
    const resume = edit.epoch === this.epoch && edit.turn === currentTurn ? currentTurn : undefined
    return this.replace(items ?? this.items, version, resume)
  }

  add(text: string, images: string[], turn: string) {
    return this.replace([...this.items, { text, images }], this.version, turn)
  }

  remove(index: number) {
    return !!this.items[index] && this.replace(this.items.filter((_, i) => i !== index), this.version)
  }

  async send(submit: Submit, turn?: string) {
    if (this.busy || !this.items.length || !this.active()) return false
    const batch = this.items
    this.turn = undefined
    const epoch = this.epoch
    const images = batch.flatMap((row) => row.images)
    const body = batch.map((row) => row.text).filter(Boolean).join('\n\n')
    const text = appendImageNote(body, images.map((file) => basename(file)))
    this.pending = true
    this.update({ queueBusy: true })
    let lateVersion: string | undefined
    let received = false
    const confirmed = () => {
      received = true
      if (lateVersion && this.version === lateVersion && !this.busy) {
        void this.replace([], lateVersion)
        this.rpc.queueDelivered?.(images)
      }
    }
    try {
      const request = this.snapshot && this.rpc.queue
      const claim = request && await request({ ...this.binding, action: 'claim', version: this.version })
      if (this.active() && this.epoch === epoch) {
        if (await submit(text, { images, turn, onLateConfirmation: confirmed })) received = true
      }
      const sent = received
      const next = claim && request && await request({ ...this.binding, action: sent ? 'complete' : 'release', version: claim.version })
      this.apply(next?.items ?? (sent ? [] : batch), next)
      if (sent) this.rpc.queueDelivered?.(images)
      else lateVersion = this.version
      return sent
    } catch {
      return this.failed()
    } finally {
      this.pending = false
      this.update({ queueBusy: this.busy, queuePaused: !!this.items.length })
      if (received && lateVersion) confirmed()
    }
  }
}
