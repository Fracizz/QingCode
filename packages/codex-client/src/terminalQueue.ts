import { orderReferencedImages, terminalImageNames } from './attachmentText'
import { t } from '../../protocol/src/i18n'
import { isQueueMessage, isTerminalCompactCommand, isTerminalLiveText, terminalSkillInvocation } from '../../protocol/src/terminalChat'
import type { TerminalChatSkill, TerminalQueueItem, TerminalQueueSnapshot } from '../../protocol/src/terminalChat'
import type { TerminalChatRpc, TerminalChatState } from './terminalChat'

type Binding = { termId: string; sessionId: string }
type Submit = (text: string, options: {
  images: string[]
  turn?: string
  queued: true
  /** 即将向终端写入任何内容。未调用就返回 false 时，终端原样未动，可以放心重试。 */
  onWrite: () => void
  /** 即将写回车。此后即使返回 false，内容也可能已送达。 */
  /** 写回车前调用；随后确知请求在写入前就被拒绝时以 false 再次调用，正文留在队列里正常重试。 */
  onAttempt: (attempted?: boolean) => void
  onLateConfirmation: (nextTurn?: string) => void
}) => Promise<boolean>

function queueMessage(items: readonly TerminalQueueItem[]) {
  // 编辑队列可能改变引用顺序，提交前逐条按正文重新排图。
  const images = items.flatMap((row) => {
    const names = terminalImageNames(row.text, row.images)
    return orderReferencedImages(row.text, row.images.map((path, index) => ({ name: names[index]!, path }))).map(({ path }) => path)
  })
  return { images, text: items.map((row) => row.text).filter(Boolean).join('\n\n') }
}

/** steerImages：目标支持带图引导。旧目标只能「插入」含图片的消息。技能引导时改写成普通正文，见 terminalSkillSteerText。 */
export function canSendTerminalQueueItem(item: TerminalQueueItem, mode: 'steer' | 'insert', steerImages = false, pathMessages = false) {
  const images = mode === 'insert' || steerImages
  if (item.images.length && images && !item.text.trim()) return true
  if (!item.images.length && terminalSkillInvocation(item.text)) return true
  return (images || !item.images.length) && isTerminalLiveText(queueMessage([item]).text, pathMessages)
}

/** 技能不能引导的原因。技能列表未加载或没有这一项时返回 undefined，由发送前重新读取的列表决定。 */
export function terminalSkillSteerBlock(text: string, skills: readonly TerminalChatSkill[] | undefined): string | undefined {
  const name = terminalSkillInvocation(text)
  const skill = skills?.find((item) => item.name === name)
  if (!skill || skill.modelInvocable) return undefined
  return skill.modelInvocable === false
    ? t('此技能只能由用户直接调用，不能引导。可用「插入」，或等本轮结束自动发送。')
    : t('电脑上的服务版本不支持技能引导，更新后可用。现在可用「插入」，或等本轮结束自动发送。')
}

/**
 * CLI 在运行中只会排队以 `/技能名` 开头的输入，本轮结束才执行。改写成普通正文才能送进当前轮，由 Claude 决定是否调用。
 * 没有参数时在技能名后补字，避免光标停在技能名上触发 CLI 的补全。
 */
export function terminalSkillSteerText(text: string, skills: readonly TerminalChatSkill[] | undefined): string | undefined {
  const name = terminalSkillInvocation(text)
  if (!skills?.some((item) => item.name === name && item.modelInvocable)) return undefined
  const skill = text.trim()
  return skill === '/' + name ? t('请使用 {skill} 技能', { skill }) : t('请使用 {skill}', { skill })
}

const sameItems = (a: readonly TerminalQueueItem[], b: readonly TerminalQueueItem[]) => JSON.stringify(a) === JSON.stringify(b)

/** 正在投递的消息不在队列里显示。领取期间各项操作都被锁定，显示序号与内部序号不一致不影响操作。 */
function visibleQueue(items: TerminalQueueItem[], hidden?: number | 'all') {
  const rows = hidden === 'all' ? [] : hidden === undefined ? items : items.filter((_, i) => i !== hidden)
  return { queued: rows.map((item) => item.text), queueItems: rows }
}

// 支持共享轮次的目标保存发送安排，可见客户端核对原轮后按版本领取。
export class ChatQueue {
  private snapshot?: TerminalQueueSnapshot
  private items: TerminalQueueItem[] = []
  private pending = false
  private epoch = 0
  private editing?: { version: string; turn?: string; epoch: number }
  private serial = 0
  /** 回车已写出但未确认时保留的领取版本，供迟到回执完成本次领取。 */
  private hold?: string
  /** 无共享队列的旧目标：上次回车可能已送达，用户改动正文前不能再发。 */
  private suspect = false
  /** 审批、提问或回合收尾时目标暂时收回排队标识，挂起原轮；同一轮恢复后自动继续，不显示为暂停。 */
  private suspended?: string
  /** 原轮内连续未能写入终端的次数。偶发的读屏或版本竞争自动重试，屡次失败再交给用户。 */
  private retries = 0
  /** 尚未写入任何内容就放弃的连续次数（读屏未就绪、输入版本刚变化）。终端没有被动过，一直重试，只逐步放慢。 */
  private deferrals = 0
  private retryAt = 0
  /** 显式暂停的次数。发送期间被暂停（接管、换轮、编辑）就不再自动重试。 */
  private pauses = 0
  turn?: string

  constructor(
    private readonly rpc: TerminalChatRpc,
    private readonly binding: Binding,
    private readonly update: (patch: Partial<TerminalChatState>) => void,
    private readonly active: () => boolean,
  ) {}

  get busy() { return this.pending || !!this.snapshot?.busy }
  get scheduledTurn() { return this.turn ?? this.suspended }
  /** 有已绑定原轮的待发消息，或正在领取：后台代发据此决定是否继续回读。 */
  get waiting() { return this.pending || (!!this.scheduledTurn && !!this.items.length) }
  get version() { return this.snapshot?.version ?? String(this.serial) }
  get unverified() { return !!this.hold || this.suspect || !!this.snapshot?.unverified }
  // 旧服务只能完成整队。只有队列恰好一条时可沿用原领取。
  private get canDeliverItem() { return !this.snapshot || !!this.snapshot.itemDelivery || this.items.length === 1 }

  pause() {
    this.epoch++
    this.pauses++
    this.retries = this.deferrals = this.retryAt = 0
    if (!this.turn && !this.suspended) return
    this.turn = this.suspended = undefined
    this.update({ queuePaused: !!this.items.length })
  }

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
    if (pending || !ready || Date.now() < this.retryAt || this.busy || this.unverified || !this.items.length) return
    this.suspended = undefined
    this.turn = saved
  }

  observe(next: TerminalQueueSnapshot | undefined, atRead: string) {
    if (!this.rpc.queue || !next || this.pending || atRead !== this.version || next.version === this.snapshot?.version) return
    this.pause()
    this.apply(next.items, next, next.turn)
  }

  private apply(items: TerminalQueueItem[], snapshot?: TerminalQueueSnapshot, turn?: string) {
    // 其他端已核对并改动，或领取已由别处结束，本端的迟到回执不再有意义。
    if (this.hold && snapshot?.version !== this.hold && !snapshot?.unverified) this.hold = undefined
    this.snapshot = snapshot
    this.items = items
    this.turn = items.length && !this.unverified ? turn : undefined
    this.suspended = undefined
    this.serial++
    // 待核对时仍要显示原消息，供用户删除或修改。
    const claimed = snapshot?.busy && !this.hold ? snapshot.claimed : undefined
    this.update({ ...visibleQueue(items, claimed), queueVersion: this.version,
      queuePaused: !!items.length && !this.turn && !this.suspended, queueBusy: this.busy, queueUnverified: this.unverified && !!items.length,
      queueItemDelivery: this.canDeliverItem, queueSkills: !!snapshot?.skillDelivery,
      queueCompact: !!snapshot?.compactDelivery,
      queueError: undefined })
  }

  private failed() {
    this.pause()
    this.update({ queueError: t('队列未同步，请检查连接和最新队列后再操作。') })
    return false
  }

  replace(items: TerminalQueueItem[], version: string, turn?: string): boolean | Promise<boolean> {
    if (this.busy || !this.active() || version !== this.version) return false
    if (items.some(({ text, images }) => !isQueueMessage(text, images, {
      allowSkill: this.snapshot?.skillDelivery, allowCompact: this.snapshot?.compactDelivery }))) return false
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
    const pauses = this.pauses
    this.pending = true
    this.update({ queueBusy: true })
    return this.rpc.queue({ ...this.binding, version, action: 'replace', items,
      ...(this.snapshot.sharedTurn && turn ? { turn } : {}) }).then((next) => {
      const scheduled = next.sharedTurn ? next.turn : turn
      this.apply(next.items, next, epoch === this.epoch && this.active() ? scheduled : undefined)
      if (scheduled && !this.turn && pauses === this.pauses && !this.unverified) {
        this.suspended = scheduled
        this.update({ queuePaused: false })
      }
      return true
    }).catch(() => this.failed()).finally(() => {
      this.pending = false
      this.update({ queueBusy: this.busy })
    })
  }

  async beginEdit(version: string) {
    if (version !== this.version || this.busy) return
    const turn = this.scheduledTurn
    this.pause()
    const epoch = this.epoch
    if (!await this.replace(this.items, version)) return
    this.editing = { version: this.version, turn, epoch }
    return this.version
  }

  finishEdit(items: TerminalQueueItem[] | undefined, version: string, currentTurn?: string) {
    const edit = this.editing
    if (!edit || edit.version !== version || this.version !== version) return false
    // 编辑期间原轮正常结束也可续发。中断、接管或队列版本变化时保留原消息。
    const resume = edit.epoch === this.epoch && edit.turn === currentTurn ? currentTurn : undefined
    return this.replace(items ?? this.items, version, resume)
  }

  add(text: string, images: string[], turn?: string) {
    return this.replace([...this.items, { text, images }], this.version, turn)
  }

  remove(index: number) {
    return !!this.items[index] && this.replace(this.items.filter((_, i) => i !== index), this.version, this.scheduledTurn)
  }

  sendItem(index: number, version: string, mode: 'steer' | 'insert', submit: Submit, steerImages = false, pathMessages = false) {
    const item = this.items[index]
    if (!item || version !== this.version || !this.canDeliverItem || !canSendTerminalQueueItem(item, mode, steerImages, pathMessages)) return false
    return this.send(submit, undefined, index, mode)
  }

  sendNext(submit: Submit, turn?: string) {
    return this.send(submit, turn, this.snapshot?.sharedTurn && this.snapshot.itemDelivery ? 0 : undefined)
  }

  async send(submit: Submit, turn?: string, index?: number, mode?: 'steer' | 'insert') {
    if (this.busy || this.unverified || !this.items.length || !this.active()) return false
    const batch = this.items
    const scheduled = this.scheduledTurn
    this.turn = this.suspended = undefined
    const epoch = this.epoch
    const pauses = this.pauses
    // 压缩不产生提交回执，也不开始新的一轮，后面的消息沿用原轮，由目标在压缩结束后放行。
    const compact = index !== undefined && isTerminalCompactCommand(batch[index]!.text)
    const { images, text } = queueMessage(index === undefined ? batch : [batch[index]!])
    const remaining = index === undefined ? [] : batch.filter((_, i) => i !== index)
    this.pending = true
    // 自动发送时正文已显示为待发送气泡，队列里先隐藏，避免同一条既显示已发又显示排队。
    // 引导和插入在原行按钮上显示进度，保留原行。
    this.update({ queueBusy: true, ...(mode ? {} : visibleQueue(batch, index ?? 'all')) })
    let attempted = false
    let wrote = false
    let received = false
    let late: (() => void) | undefined
    let deliveredTurn: string | undefined
    const confirmed = (nextTurn?: string) => {
      received = true
      deliveredTurn = mode === 'steer' ? scheduled : nextTurn
      late?.()
    }
    try {
      const request = this.snapshot && this.rpc.queue
      const claim = request && await request({ ...this.binding, version: this.version,
        ...(index !== undefined && this.snapshot?.itemDelivery ? { action: 'claimItem', index } : { action: 'claim' }) })
      if (this.active() && this.epoch === epoch) {
        const onAttempt = (value = true) => { attempted = value }
        if (await submit(text, { images, turn, queued: true, onWrite: () => { wrote = true }, onAttempt, onLateConfirmation: confirmed })) received = true
      }
      if (received || !attempted) {
        const retryTurn = !received && pauses === this.pauses && (!turn || !wrote || this.retries < 2) ? scheduled : undefined
        const nextTurn = received ? deliveredTurn ?? (mode === 'steer' || compact ? scheduled : undefined) : retryTurn
        const next = claim && request && await request({ ...this.binding, action: received ? 'complete' : 'release', version: claim.version,
          ...(claim.sharedTurn && nextTurn ? { turn: nextTurn } : {}) })
        this.apply(next?.items ?? (received ? remaining : batch), next, next?.sharedTurn ? next.turn : nextTurn)
        // 用下一次回读取证。重绘和短暂不可写会挂起，换轮或接管使旧轮次失效。
        if (!received && this.scheduledTurn) this.suspend()
        if (received) {
          this.retries = this.deferrals = this.retryAt = 0
          this.rpc.queueDelivered?.(images)
        } else if (!turn || !this.scheduledTurn) this.retries = this.deferrals = this.retryAt = 0
        else if (wrote) this.retries++
        // 前两次随下一次回读立即重试，之后放慢，也给其他端留出领取的时间。
        else if (++this.deferrals > 2) this.retryAt = Date.now() + Math.min(15_000, 1000 * 2 ** (this.deferrals - 3))
        return received
      }
      // 回车已写出但未确认。不释放领取，任何一端都不能马上重发。迟到回执由本端完成领取，
      // 回执始终没来时，目标到期后标记待核对，交由用户在终端确认。
      if (claim) this.hold = claim.version
      else this.suspect = true
      this.apply(claim ? claim.items : batch, claim || undefined)
      late = () => {
        late = undefined
        void this.confirmLate(batch, images, remaining, deliveredTurn)
      }
      return false
    } catch {
      if (!attempted && turn && pauses === this.pauses && this.retries < 2) {
        this.suspended = turn
        this.retries++
        return false
      }
      return this.failed()
    } finally {
      this.pending = false
      this.update({ queueBusy: this.busy, queuePaused: !!this.items.length && !this.turn && !this.suspended })
    }
  }

  private async confirmLate(batch: TerminalQueueItem[], images: string[], remaining: TerminalQueueItem[], turn?: string) {
    const hold = this.hold
    if (hold && this.rpc.queue) {
      this.hold = undefined
      this.pending = true
      this.update({ queueBusy: true })
      try {
        const next = await this.rpc.queue({ ...this.binding, action: 'complete', version: hold,
          ...(this.snapshot?.sharedTurn && turn ? { turn } : {}) })
        this.apply(next.items, next, next.sharedTurn ? next.turn : turn)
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
      this.apply(remaining, undefined, turn)
      this.rpc.queueDelivered?.(images)
    }
  }
}
