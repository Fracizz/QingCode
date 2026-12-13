import { appendImageNote } from './attachmentText'
import { basename } from './fileLocations'
import { t } from '../../protocol/src/i18n'
import { terminalSkillTextName, type TerminalQueueItem, type TerminalQueueSnapshot } from '../../protocol/src/terminalChat'
import type { TerminalChatRpc, TerminalChatState } from './terminalChat'

type Binding = { termId: string; sessionId: string }
type Submit = (text: string, options: {
  images: string[]
  turn?: string
  /** 本批是单条技能调用。发送前须按当前技能列表核对，不能当作普通正文或内置命令。 */
  skill?: boolean
  /** 即将写回车。此后即使返回 false，内容也可能已送达。 */
  onAttempt: () => void
  onLateConfirmation: () => void
}) => Promise<boolean>

// 技能调用（/技能名 参数）也可排队，但不带图片，且送达时单独成批，不与前后正文合并。
export function isQueueMessage(text: string, images: readonly string[] = []) {
  return (!!text.trim() || !!images.length) &&
    (!/^[\s\p{Cf}]*[!/]/u.test(text) || (!images.length && !!terminalSkillTextName(text)))
}

const isSkillItem = (item: TerminalQueueItem) => /^[\s\p{Cf}]*\//u.test(item.text)

/** 下一批：与主聊天一致，每条排队消息单独开启一轮，本轮结束后再发下一条。 */
export function nextQueueBatch(items: readonly TerminalQueueItem[]) {
  return items.length ? 1 : 0
}

const sameItems = (a: readonly TerminalQueueItem[], b: readonly TerminalQueueItem[]) => JSON.stringify(a) === JSON.stringify(b)

// 队列内容归终端，只有本次显式排队的可见控制器持有自动发送资格。其他设备或重连只读回暂停的副本。
export class ChatQueue {
  private snapshot?: TerminalQueueSnapshot
  private items: TerminalQueueItem[] = []
  private pending = false
  private epoch = 0
  private editing?: { version: string; turn?: string; epoch: number }
  private serial = 0
  /** 回车已写出但未确认时保留的领取版本，供迟到回执完成本次领取。 */
  private hold?: string
  /** 分批送达后剩余内容等待接到新一轮。after 为发送前的轮次，新轮出现后才恢复自动发送。 */
  private follow?: { epoch: number; after?: string; expires: number }
  /** 无共享队列的旧目标：上次回车可能已送达，用户改动正文前不能再发。 */
  private suspect = false
  /** 读屏失败、切走视图等暂时不能核对时挂起的原轮，回到同一轮后自动恢复，不显示为暂停。 */
  private suspended?: string
  turn?: string

  constructor(
    private readonly rpc: TerminalChatRpc,
    private readonly binding: Binding,
    private readonly update: (patch: Partial<TerminalChatState>) => void,
    private readonly active: () => boolean,
  ) {}

  get busy() { return this.pending || !!this.snapshot?.busy }
  get version() { return this.snapshot?.version ?? String(this.serial) }
  get unverified() { return !!this.hold || this.suspect || !!this.snapshot?.unverified }

  pause() {
    this.epoch++
    const had = this.turn ?? this.suspended ?? this.follow
    this.turn = this.suspended = this.follow = undefined
    if (had) this.update({ queuePaused: !!this.items.length })
  }

  /** 插入会打断原轮并开启新一轮：其余排队消息接到新一轮，结束后照常逐条发送，与主聊一致不暂停。 */
  handoff() {
    const after = this.turn ?? this.suspended
    if (!after) return false
    this.epoch++
    this.turn = this.suspended = undefined
    this.follow = { epoch: this.epoch, after, expires: Date.now() + 60_000 }
    return true
  }

  /** 是否仍在等待接续：挂起或等待新一轮时不算暂停。 */
  private get waiting() { return !!(this.turn ?? this.suspended ?? this.follow) }

  /** 暂时无法核对：作废进行中的领取，但保留原轮，之后由 reconcile 决定恢复或暂停。 */
  suspend() {
    this.epoch++
    if (!this.turn) return
    this.suspended = this.turn
    this.turn = undefined
  }

  /**
   * 回到同一轮且可以核对时恢复自动发送；轮次已变化则转为暂停，交给用户确认。
   * pending 表示目标暂时收回了排队标识（审批、提问或回合收尾），此时继续等待原标识回来。
   */
  reconcile(turn: string | undefined, ready: boolean, broken = false, pending = false) {
    const saved = this.suspended
    if (!saved) return
    if (broken || (turn !== saved && (turn || !pending))) return this.pause()
    if (pending || !ready || this.busy || this.unverified || !this.items.length) return
    this.suspended = undefined
    this.turn = saved
  }

  /** 上一批已送达且还有剩余时，接到随后开始的新一轮，本轮结束再发下一批。 */
  adopt(turn: string | undefined, running: boolean) {
    const follow = this.follow
    if (!follow) return
    if (follow.epoch !== this.epoch || Date.now() > follow.expires || !this.items.length || this.unverified) {
      this.follow = undefined
      if (!this.turn && !this.suspended) this.update({ queuePaused: !!this.items.length })
      return
    }
    if (this.busy || !running || !turn || turn === follow.after) return
    this.follow = undefined
    this.turn = turn
    this.update({ queuePaused: false })
  }

  observe(next: TerminalQueueSnapshot | undefined, atRead: string) {
    if (!this.rpc.queue || !next || this.pending || atRead !== this.version || next.version === this.snapshot?.version) return
    this.pause()
    this.apply(next.items, next)
  }

  private apply(items: TerminalQueueItem[], snapshot?: TerminalQueueSnapshot, turn?: string) {
    // 其他端已核对并改动，或领取已由别处结束，本端的迟到回执不再有意义。
    if (this.hold && snapshot?.version !== this.hold && !snapshot?.unverified) this.hold = undefined
    this.snapshot = snapshot
    this.items = items
    this.suspended = undefined
    this.turn = items.length && !this.unverified ? turn : undefined
    this.serial++
    this.update({ queued: items.map((item) => item.text), queueItems: items, queueVersion: this.version,
      queuePaused: !!items.length && !this.waiting, queueBusy: this.busy, queueUnverified: this.unverified && !!items.length,
      queueError: undefined })
  }

  private failed() {
    this.pause()
    this.update({ queueError: t('队列未同步，请检查连接和最新队列后再操作。') })
    return false
  }

  replace(items: TerminalQueueItem[], version: string, turn = this.turn ?? this.suspended): boolean | Promise<boolean> {
    if (this.busy || !this.active() || version !== this.version) return false
    if (items.some(({ text, images }) => !isQueueMessage(text, images))) return false
    if (items.length > 64 || items.reduce((n, row) => n + row.images.length, 0) > 50 ||
        new TextEncoder().encode(JSON.stringify(items)).length > 1024 * 1024 - 512) {
      this.update({ queueError: t('队列过长，请缩短正文或减少附件。') })
      return false
    }
    if (!this.snapshot || !this.rpc.queue) {
      // 打开编辑或原样保存不算核对，改动正文才算用户已处理可能送达的内容。
      if (!items.length || !sameItems(items, this.items)) this.suspect = false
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
    const turn = this.turn ?? this.suspended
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

  /** 引导或插入送达后移除对应的排队消息；队列已被改动或已不含该条时不处理。 */
  removeItem(item: TerminalQueueItem) {
    const index = this.items.findIndex((row) => sameItems([row], [item]))
    return index >= 0 && this.remove(index)
  }

  async send(submit: Submit, turn?: string) {
    if (this.busy || this.unverified || !this.items.length || !this.active()) return false
    const all = this.items
    const count = nextQueueBatch(all)
    const batch = all.slice(0, count)
    const rest = all.slice(count)
    const skill = isSkillItem(batch[0]!)
    this.turn = undefined
    this.follow = undefined
    const epoch = this.epoch
    const images = batch.flatMap((row) => row.images)
    const body = batch.map((row) => row.text).filter(Boolean).join('\n\n')
    const text = skill ? body.trim() : appendImageNote(body, images.map((file) => basename(file)))
    this.pending = true
    this.update({ queueBusy: true })
    let attempted = false
    let received = false
    let settled = -1
    let late: (() => void) | undefined
    const confirmed = () => {
      received = true
      late?.()
    }
    try {
      const request = this.snapshot && this.rpc.queue
      const claim = request && await request({ ...this.binding, action: 'claim', version: this.version })
      if (this.active() && this.epoch === epoch) {
        const onAttempt = () => { attempted = true }
        if (await submit(text, { images, turn, skill, onAttempt, onLateConfirmation: confirmed })) received = true
        // 空闲时手动发送会在提交前暂停队列，以提交后的状态判断是否仍可接续。
        settled = this.epoch
      }
      if (received || !attempted) {
        const next = claim && request && await request(received
          ? { ...this.binding, action: 'complete', version: claim.version, ...(rest.length ? { count } : {}) }
          : { ...this.binding, action: 'release', version: claim.version })
        this.apply(next?.items ?? (received ? rest : all), next)
        if (received) this.rpc.queueDelivered?.(images)
        if (received && this.items.length && this.epoch === settled && this.active()) {
          this.follow = { epoch: settled, after: turn, expires: Date.now() + 60_000 }
        }
        return received
      }
      // 回车已写出但未确认。不释放领取，任何一端都不能马上重发。迟到回执由本端完成领取，
      // 回执始终没来时，目标到期后标记待核对，交由用户在终端确认。
      if (claim) this.hold = claim.version
      else this.suspect = true
      this.apply(claim ? claim.items : all, claim || undefined)
      late = () => {
        late = undefined
        void this.confirmLate(all, count, images)
      }
      return false
    } catch {
      return this.failed()
    } finally {
      this.pending = false
      this.update({ queueBusy: this.busy, queuePaused: !!this.items.length && !this.waiting })
    }
  }

  private async confirmLate(batch: TerminalQueueItem[], count: number, images: string[]) {
    const hold = this.hold
    if (hold && this.rpc.queue) {
      this.hold = undefined
      this.pending = true
      this.update({ queueBusy: true })
      try {
        const next = await this.rpc.queue({ ...this.binding, action: 'complete', version: hold,
          ...(count < batch.length ? { count } : {}) })
        this.apply(next.items, next)
        this.rpc.queueDelivered?.(images)
      } catch {
        // 已有人改过队列，目标拒绝清除。保留当前内容和待核对提示。
      } finally {
        this.pending = false
        this.update({ queueBusy: this.busy, queueUnverified: this.unverified && !!this.items.length })
      }
      return
    }
    if (this.suspect && sameItems(this.items, batch)) {
      this.suspect = false
      this.apply(batch.slice(count), undefined)
      this.rpc.queueDelivered?.(images)
    }
  }
}
