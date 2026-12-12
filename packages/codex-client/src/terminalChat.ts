import { isTerminalChatCommand } from '../../protocol/src/terminalChat'
import { t, translateMessage } from '../../protocol/src/i18n'
import { effortLabel } from './modelText'
import type { ModelOption } from './modelSelection'
import type {
  TerminalChatInputParams, TerminalChatInputResult, TerminalChatReadParams, TerminalChatReadResult, TerminalCommandPickerAction,
} from '../../protocol/src/terminalChat'
import type { TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import type { ItemView } from './conversationState'
import { terminalTranscriptItems } from './terminalTranscript'
import { terminalCommandPicker, terminalCommandResult, terminalEffortLevels, type TerminalCommandPicker } from './terminalCommandPicker'
import { terminalPermissionLabel, terminalPermissionMode, terminalPermissionModes, type TerminalPermissionMode } from './terminalPermissions'

export type { TerminalCommandPicker } from './terminalCommandPicker'

export type TerminalChatRpc = {
  read(params: TerminalChatReadParams): Promise<TerminalChatReadResult>
  input(params: TerminalChatInputParams): Promise<TerminalChatInputResult>
}
export type TerminalChatState = {
  model?: string
  modelIds?: boolean
  effortPicker?: boolean
  fastModeCommand?: boolean
  fastMode?: boolean
  commandPicker?: boolean
  commandNotice?: string
  picker?: TerminalCommandPicker
  effort?: string
  permissionMode?: TerminalPermissionMode
  permissionTarget?: TerminalPermissionMode
  canCyclePermission?: boolean
  canQueue?: boolean
  queued?: readonly string[]
  queuePaused?: boolean
  items: ItemView[]
  loading: boolean
  hasEarlier: boolean
  historyBefore?: string
  sending: boolean
  working: boolean
  blocked: boolean
  writable: boolean
  error: string | null
  notice: string | null
}

/** 聊天只提示命令已提交，用户自行决定何时切换视图。 */
export function terminalCommandNotice(text: string): string {
  const command = text.trim()
  // 不带参数的 /model 需要在 CLI 里选择。提交指定模型不代表 CLI 已经切换成功。
  return command.startsWith('/model ')
    ? t('已发送 {command}，会话确认后将更新模型名称。', { command })
    // /compact 可附带用户正文，提示里只展示命令名。
    : t('已发送 {command}，可切换到「终端」查看或继续操作。', { command: command.split(' ', 1)[0]! })
}

/** 终端只标记当前会话上报过的模型，不能拿结构化对话的偏好或默认模型补选。 */
export function terminalModelChoices(models: ModelOption[], model: string | undefined,
  modelIds: boolean, hidden: readonly string[] | undefined,
  capabilities?: Pick<TerminalChatState, 'effortPicker' | 'commandPicker' | 'fastModeCommand' | 'fastMode'>) {
  // /model 成功时可能只回报 “Opus 5.5”。仅接受唯一的完整名称，不按系列、前缀或列表顺序猜测。
  const name = model?.replace(/^Claude /u, '')
  const named = models.filter((item) => item.model !== 'default' && item.displayName.replace(/^Claude /u, '') === name)
  const selected = models.find((item) => item.model === model) ??
    models.find((item) => item.model !== 'default' && model && item.resolvedModel === model) ??
    (named.length === 1 ? named[0] : undefined)
  const show = model && !selected?.hidden && !hidden?.includes(model) && !(selected && hidden?.includes(selected.model))
  return {
    options: models.filter((item) => !item.hidden && isTerminalChatCommand('/model ' + item.model, modelIds)),
    selected: show ? selected?.model : undefined,
    efforts: show && capabilities?.commandPicker && capabilities.effortPicker
      ? selected?.efforts.filter(({ value }) => terminalEffortLevels.includes(value)) ?? [] : [],
    speedId: capabilities?.fastMode === undefined ? undefined : capabilities.fastMode ? 'fast' : null,
    speeds: show && capabilities?.fastModeCommand && selected?.supportsFastMode ? [
      { id: null, label: t('标准'), description: terminalSpeedConfirmation(false), boltCount: 0 },
      { id: 'fast', label: t('快速'), description: terminalSpeedConfirmation(true), boltCount: 1 },
    ] : [],
    label: show ? translateMessage(selected?.displayName ?? model) : t('模型'),
    tooltip: show ? model : undefined,
  }
}

export type TerminalModelSetting = { effort: string } | { fastMode: boolean }

export function terminalSpeedConfirmation(fast: boolean) {
  return fast
    ? t('开启快速模式可能额外计费，Claude 可能切换模型并记住此设置。')
    : t('切换到标准速度后，Claude 可能记住此设置。')
}

type PickerSession = {
  command: string
  revision: string
  sendId: string
  expires: number
  effortTarget?: string
}

function samePicker(a: TerminalCommandPicker, b?: TerminalCommandPicker): boolean {
  return a.kind === 'effort' ? b?.kind === 'effort' && a.selected === b.selected
    : b?.kind === 'confirm' && a.setting === b.setting && a.target === b.target
}

type PendingSubmission = { sendId: string; revision?: string; confirm?: () => void }

export type TerminalChatController = {
  start(): void
  setVisible?(visible: boolean): void
  dispose(): void
  /** 返回 false 后仍可能收到同一提交的回执。调用方仅可清除未再编辑的原草稿。 */
  send(text: string, images?: string[], onLateConfirmation?: () => void): Promise<boolean>
  setModelOption(model: string, setting: TerminalModelSetting): Promise<boolean>
  pickCommand(choice: string): Promise<boolean>
  setPermissionMode(mode: TerminalPermissionMode): Promise<boolean>
  stop(): Promise<void>
  earlier(): Promise<void>
  enqueue?(text: string): boolean
  removeQueued?(index: number): void
}

// 只查最后两条分隔线之间的输入区。上方的历史消息可能包含提示符和审批文案。
export function claudePrompt(lines: string[] | null, command?: string): string | null {
  if (!lines) return null
  let bottom = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/^\s*─{8}/u.test(lines[i]!)) continue
    if (bottom < 0) {
      bottom = i
      continue
    }
    const input = lines.slice(i + 1, bottom).join('\n').trim()
    if (!/^❯(?:\s|$)/u.test(input)) return null
    // 只移除提示符和它自带的一格，保留首行缩进。
    const value = input.slice(2)
    const footer = lines.slice(bottom + 1)
    if (footer.some((line) => /enter to (?:select|confirm)|esc to cancel/iu.test(line))) return null
    // Claude 也会把命令补全画在输入框下方。只放行本次命令、回显和唯一选中项三者完全相同的情况。
    const selected = footer.filter((line) => line.includes('❯'))
    if (selected.length && (selected.length !== 1 || value !== command ||
      /^\s*❯\s+(\/\S+)(?:\s+[^❯]*)?$/u.exec(selected[0]!)?.[1] !== command)) return null
    return value
  }
  return null
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
// Claude 自行排版输入区，xterm 的 isWrapped 不会标出这些折行。
// 只在屏幕换行处匹配原文换行或行尾被裁掉的空格，正文中的空格和缩进必须一致。
function matchesPromptBody(visible: string, text: string): boolean {
  const expected = text.replace(/\r\n?/gu, '\n').replace(/\t/gu, '    ').trimEnd()
  let offset = 0
  const rows = visible.split('\n')
  for (const [index, row] of rows.entries()) {
    if (index > 0) {
      if (!row.startsWith('  ')) return false
      while (expected[offset] === ' ') offset++
      if (expected[offset] === '\n') offset++
    }
    const body = index ? row.slice(2) : row
    if (!expected.startsWith(body, offset)) return false
    offset += body.length
  }
  return offset === expected.length
}

function echoed(before: string, next: string, text: string, image: boolean) {
  if (!next.startsWith(before) || next === before) return false
  const added = next.slice(before.length)
  if (image) return /^\[Image #\d+\]$/u.test(added.trim())
  if (/^\[Pasted text #\d+(?: \+\d+ lines?)?\]$/iu.test(added.trim())) return true
  return matchesPromptBody(added, text) || (!!before && added.startsWith(' ') && matchesPromptBody(added.slice(1), text))
}

export function createTerminalChat(
  rpc: TerminalChatRpc, screen: () => string[] | null, onState: (state: TerminalChatState) => void,
  binding: { termId: string; sessionId: string },
): TerminalChatController {
  let disposed = false
  let started = false
  let visible = true
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let before: string | undefined
  let after: string | undefined
  let entries: TerminalTranscriptEntry[] = []
  let latest: TerminalChatReadResult | undefined
  let actionError: string | null = null
  let unconfirmed: PendingSubmission | undefined
  let pickerSession: PickerSession | undefined
  let modelNotice: { text: string; expires: number } | undefined
  let queuedTurn: string | undefined
  function pauseQueue() {
    if (!queuedTurn) return
    queuedTurn = undefined
    update({ queuePaused: true, canQueue: false })
  }
  let reading: Promise<void> | undefined
  let state: TerminalChatState = {
    items: [], loading: true, hasEarlier: false, sending: false, working: false,
    blocked: false, writable: false, error: null, notice: null,
  }
  function update(patch: Partial<TerminalChatState>) {
    if (disposed) return
    if ((Object.keys(patch) as (keyof TerminalChatState)[]).every((key) => state[key] === patch[key])) return
    state = { ...state, ...patch }
    onState(state)
  }

  async function read(earlier = false) {
    if (disposed) return
    try {
      const page = await rpc.read({ ...binding, ...(earlier ? { before } : { after }) })
      if (disposed) return
      const revisionChanged = latest?.revision !== page.revision
      // 终端回显仅在当前输入版本临时补位。跨轮次只保留主会话报告的真实档位。
      let effort = revisionChanged || latest?.effort ? undefined : state.effort
      latest = page
      // 超时后继续用原发送 ID 对账。接管或切换版本本身不能算作发送成功。
      if (unconfirmed && page.submitted === unconfirmed.sendId) {
        const { confirm } = unconfirmed
        unconfirmed = undefined
        actionError = null
        confirm?.()
      }
      let items = state.items
      if (!page.unavailable) {
        const replace = page.reset || (!earlier && !after)
        if (replace || page.entries.length) {
          entries = replace ? page.entries : earlier ? [...page.entries, ...entries] : [...entries, ...page.entries]
          items = terminalTranscriptItems(entries)
        }
        if (replace || earlier) before = page.before
        if (replace || !earlier) after = page.after
      }
      const working = page.status?.state === 'working'
      const blocked = page.status?.state === 'blocked'
      const lines = screen()
      let picker: TerminalCommandPicker | undefined
      const idle = page.status?.source === 'hook' && (page.status.state === 'idle' || page.status.state === 'done')
      const commandPicker = !!page.commandPicker && idle
      // 聊天记录中的切换提示可随历史回看。只有回执尚未写入时才需要短暂显示终端回显。
      const switched = !earlier && page.entries.some((entry) => entry.kind === 'modelSwitch' || entry.kind === 'effortSwitch')
      if (switched || revisionChanged || page.model !== state.model || (modelNotice && modelNotice.expires <= Date.now())) modelNotice = undefined
      if (pickerSession) {
        const active = pickerSession
        if (!commandPicker || !page.writable || active.revision !== page.revision || Date.now() >= active.expires) {
          pickerSession = undefined
        } else if (lines) {
          picker = terminalCommandPicker(lines, active.command, active.effortTarget)
          if (picker && state.picker && samePicker(state.picker, picker)) picker = state.picker
          if (!picker && claudePrompt(lines) === '') {
            const result = terminalCommandResult(lines, active.command)
            if (active.command === '/effort') {
              if (active.effortTarget && result === active.effortTarget) {
                effort = result
                if (!switched) modelNotice = {
                  text: t('思考强度已切换为{effort}', { effort: effortLabel(result) }), expires: Date.now() + 4500,
                }
              }
            } else if (!switched) {
              const text = result ? t('当前终端模型为 {model}。', { model: result }) : terminalCommandNotice(active.command)
              modelNotice = { text, expires: Date.now() + 4500 }
            }
            pickerSession = undefined
          }
        }
      }
      // 旧 daemon 的 writable 不含待确认状态。版本未改变时禁止重复提交或切权限。
      const prompt = claudePrompt(lines)
      const ready = page.writable && unconfirmed?.revision !== page.revision && !!lines && (working || prompt === '')
      const notice = prompt || picker || modelNotice ? null : !blocked && !state.sending && !ready && !actionError
        ? t('请到终端检查提示或未发送的输入。')
        : page.unavailable ? t('尚未读到会话记录，可在终端查看实时输出。') : null
      const permissionMode = terminalPermissionMode(lines)
      const canCyclePermission = !!permissionMode && !!page.permissionCycle && ready && idle
      const canQueue = !!page.queueTurn && working && ready && page.status?.source === 'hook'
      if (queuedTurn && (queuedTurn !== page.queueTurn || !ready || page.status?.source !== 'hook' ||
          (!working && page.status.state !== 'done'))) pauseQueue()
      update({ picker: state.sending && picker?.kind === 'effort' ? undefined : picker, commandPicker,
        commandNotice: modelNotice?.text, effort: page.effort ?? effort, canQueue, items, model: page.model,
        fastModeCommand: !!page.fastModeCommand && idle, fastMode: page.fastMode,
        modelIds: page.modelIds, effortPicker: page.effortPicker, permissionMode, canCyclePermission,
        loading: false, hasEarlier: !!before, historyBefore: before, working, blocked, writable: ready && !blocked, error: actionError, notice })
    } catch {
      latest = undefined
      pickerSession = modelNotice = undefined
      pauseQueue()
      update({ picker: undefined, commandNotice: undefined, effort: undefined, fastMode: undefined, canQueue: false, loading: false, writable: false, canCyclePermission: false, permissionMode: undefined, error: t('读取终端聊天失败，正在重试。') })
    }
  }

  // 向前翻页与增量读取串行，防止后到的快照覆盖已接收的消息。
  async function refresh(earlier = false) {
    while (reading) await reading
    if (disposed || (earlier && !before)) return
    reading = read(earlier).finally(() => { reading = undefined })
    await reading
  }
  async function poll() {
    const current = generation
    if (!state.sending) await refresh()
    // 只在可见界面、原轮正常结束且提示符为空时提交一次。先摘除自动触发标记，失败不重试。
    if (!disposed && visible && generation === current && queuedTurn && !state.sending &&
        latest?.queueTurn === queuedTurn && latest.status?.source === 'hook' && latest.status.state === 'done') {
      const turn = queuedTurn
      const batch = state.queued
      queuedTurn = undefined
      if (batch?.length) {
        const confirmed = () => {
          if (state.queued === batch) update({ queued: [], queuePaused: false })
        }
        if (await submit(batch.join('\n\n'), { onLateConfirmation: confirmed, turn })) confirmed()
        else if (state.queued === batch) update({ queuePaused: true })
      }
    }
    if (!disposed && visible && generation === current) timer = setTimeout(poll, state.working ? 550 : 1200)
  }

  async function switchPermission(target: TerminalPermissionMode, initial: TerminalPermissionMode,
    cycle: () => Promise<void>, cancelled: () => boolean) {
    // Shift+Tab 的循环取决于 CLI。只有确认屏幕切到新档位后，才允许继续下一步。
    const visited = new Set<TerminalPermissionMode>()
    let mode = initial
    while (mode !== target) {
      const lines = screen()
      if (cancelled() || claudePrompt(lines) !== '' || terminalPermissionMode(lines) !== mode) throw new Error()
      if (visited.has(mode)) return false
      visited.add(mode)
      await cycle()
      const deadline = Date.now() + 3000
      let candidate: TerminalPermissionMode | undefined
      for (;;) {
        await delay(80)
        if (cancelled() || Date.now() >= deadline) throw new Error()
        const next = screen()
        // xterm 正在回放时读屏会暂时为空，等待两次连续一致的结果，不补发按键。
        if (!next) {
          candidate = undefined
          continue
        }
        if (claudePrompt(next) !== '') throw new Error()
        const changed = terminalPermissionMode(next)
        if (candidate && changed !== candidate) throw new Error()
        if (!changed || changed === mode) continue
        if (!candidate) {
          candidate = changed
          continue
        }
        mode = changed
        break
      }
    }
    return true
  }

  async function pickCommand(choice: string, initial?: TerminalCommandPicker): Promise<boolean> {
    const active = pickerSession
    let picker = initial ?? state.picker
    if (!active || !picker || disposed || !visible || (!initial && state.sending) || state.blocked) return false
    if (choice !== 'cancel' && (picker.kind === 'confirm' ? choice !== 'confirm' : !picker.levels.includes(choice))) return false
    const valid = () => !disposed && visible && active === pickerSession && Date.now() < active.expires
    const readPicker = () => terminalCommandPicker(screen(), active.command, active.effortTarget)
    const write = async (action: TerminalCommandPickerAction) => {
      // 每一步都核对同一用户点选的面板与输入版本，防止切到审批、接管或断线后继续发键。
      await refresh()
      if (!valid() || !picker || !samePicker(picker, readPicker()) || latest?.revision !== active.revision) throw new Error()
      const result = await rpc.input({ ...binding, revision: active.revision, sendId: active.sendId, action })
      if (!valid()) throw new Error()
      active.revision = result.revision
      const deadline = Date.now() + 3000
      // 屏幕可能滞后于写入回执。等到面板确实改变或退回空提示符，不重发超时的按键。
      for (;;) {
        await delay(80)
        if (!valid() || Date.now() >= deadline) throw new Error()
        const lines = screen()
        if (!lines) continue
        const next = terminalCommandPicker(lines, active.command, active.effortTarget)
        if (!next && claudePrompt(lines) !== '') throw new Error()
        if (!samePicker(picker, next)) return next
      }
    }
    actionError = null
    update({ sending: true, error: null })
    try {
      if (choice === 'cancel') {
        const next = await write('cancelPicker')
        // 强度确认框的 Esc 会退回选择器；只有确认已回到原菜单才继续退出。
        if (picker.kind === 'confirm' && picker.setting === 'effort' && next?.kind === 'effort') {
          picker = next
          await write('cancelPicker')
        }
        pickerSession = undefined
        return true
      } else if (picker.kind === 'confirm') {
        await write('confirmSwitch')
      } else {
        const levels = picker.levels
        let at = levels.indexOf(picker.selected)
        const to = levels.indexOf(choice)
        while (at !== to) {
          const step = Math.sign(to - at)
          const next = await write(step < 0 ? 'effortLeft' : 'effortRight')
          at += step
          if (next?.kind !== 'effort' || next.selected !== levels[at]) throw new Error()
          picker = next
        }
        // 只写当前会话的保存键，不改默认档位。缓存变更提示必须再由用户确认。
        active.effortTarget = choice
        await write('effortSession')
      }
      return valid()
    } catch {
      pickerSession = undefined
      actionError = t('无法确认命令是否已执行，请先检查终端，避免重复操作。')
      return false
    } finally {
      // 从模型菜单直接切档时，外层 submit 负责解除发送锁并回读最终结果。
      if (!initial) {
        update({ sending: false, picker: undefined, error: actionError })
        if (!disposed && visible) void refresh()
      } else {
        update({ picker: undefined })
      }
    }
  }

  async function submit(text: string, { images = [], stop = false, permission, onLateConfirmation, turn, setting }: {
    images?: string[]
    stop?: boolean
    permission?: TerminalPermissionMode
    onLateConfirmation?: () => void
    turn?: string
    setting?: TerminalModelSetting
  }) {
    if (disposed || !visible || state.sending || !state.writable || state.working !== stop) return false
    if (!stop && !permission && !text.trim() && !images.length) return false
    const initialMode = state.permissionMode
    if (permission && (!state.canCyclePermission || !terminalPermissionModes.includes(permission))) return false
    const speed = setting && 'fastMode' in setting
    const effort = setting && 'effort' in setting ? setting.effort : undefined
    if (effort !== undefined && (!state.commandPicker || !state.effortPicker || !terminalEffortLevels.includes(effort))) return false
    if (speed && !state.fastModeCommand) return false
    const command = !stop && !images.length && isTerminalChatCommand(text.trim(), !!state.modelIds, !!state.effortPicker, speed)
    if (command) text = text.trim()
    if (!stop && !command && /^[!/]/u.test(text.trimStart())) {
      actionError = t('请在终端中输入命令。')
      update({ error: actionError })
      return false
    }
    if (!turn) pauseQueue()
    pickerSession = modelNotice = undefined
    const previous = latest
    // 切回终端即放弃未写出的按键，即便在一次 RPC 期间切走又切回也不能继续。
    const current = generation
    const cancelled = () => disposed || !visible || generation !== current
    unconfirmed = undefined
    actionError = null
    let attempted: PendingSubmission | undefined
    update({ sending: true, permissionTarget: permission, error: null })
    try {
      await refresh()
      if (cancelled() || !latest || !previous || !state.writable || latest.revision !== previous.revision || state.working !== stop) throw new Error()
      const start = latest
      if (turn && (turn !== start.queueTurn || start.status?.source !== 'hook' || start.status.state !== 'done')) return false
      if (setting && (start.model !== previous.model || (speed ? !state.fastModeCommand : !state.commandPicker))) throw new Error()
      if (command && !isTerminalChatCommand(text, !!start.modelIds, !!start.effortPicker, speed)) throw new Error()
      const sendId = crypto.getRandomValues(new Uint32Array(4)).join('-')
      let revision = start.revision
      const write = async (action: TerminalChatInputParams['action'], body?: string) => {
        if (cancelled() || !screen()) throw new Error()
        const result = await rpc.input({ ...binding, revision, sendId, action, text: body })
        revision = result.revision
      }
      if (permission) {
        if (!initialMode || !state.canCyclePermission || initialMode !== state.permissionMode) throw new Error()
        const reached = await switchPermission(permission, initialMode, () => write('cyclePermission'), cancelled)
        // 最后一次按键后没有下一次写入校验版本，须排除另一端接管或 Hook 已变更的情况。
        await refresh()
        if (cancelled() || !latest || latest.revision !== revision || !state.canCyclePermission) throw new Error()
        if (!reached) {
          actionError = t('当前会话未提供「{mode}」，已停止切换。', { mode: terminalPermissionLabel(permission) })
          return false
        }
        if (state.permissionMode !== permission) throw new Error()
        return true
      }
      if (stop) {
        await write('stop')
        return true
      }
      let expected = ''
      const paste = async (body: string, image: boolean) => {
        if (claudePrompt(screen()) !== expected) throw new Error()
        await write(command ? 'command' : image ? 'image' : 'paste', body)
        // PTY 写入成功只代表排队。确认 xterm 已画出本次粘贴，再单独发回车。
        const deadline = Date.now() + 5000 + Math.min(20000, body.length / 32)
        do {
          await delay(80)
          if (cancelled()) throw new Error()
          const next = claudePrompt(screen(), command ? text : undefined)
          if (next !== null && (command ? matchesPromptBody(next, body) : echoed(expected, next, body, image))) {
            expected = next
            return
          }
        } while (Date.now() < deadline)
        throw new Error()
      }
      for (const image of images) await paste(image, true)
      if (text.trim()) await paste(text, false)
      await delay(100)
      if (cancelled() || claudePrompt(screen(), command ? text : undefined) !== expected) throw new Error()
      if (!command) attempted = { sendId, confirm: onLateConfirmation }
      await write('submit')
      // 写入成功不代表选择或审批已经完成。
      if (command) {
        if (!cancelled() && state.commandPicker && (text === '/effort' || text.startsWith('/model '))) {
          pickerSession = { command: text, revision, sendId, expires: Date.now() + 120000 }
          // 刚写回车时屏幕可能仍是命令补全。稍等 CLI 重绘，再读最后一个面板。
          await delay(200)
          update({ writable: false, canCyclePermission: false })
          if (effort) {
            // 菜单中点选的档位仅对刚发出的 /effort 有效。等待重绘期间不重发命令，也不自动确认重读历史。
            const deadline = Date.now() + 3000
            while (!cancelled() && pickerSession?.sendId === sendId && Date.now() < deadline) {
              const panel = terminalCommandPicker(screen(), text)
              if (panel?.kind === 'effort') return await pickCommand(effort, panel)
              await delay(80)
            }
            if (cancelled()) return false
            pickerSession = undefined
            throw new Error()
          }
        }
        return true
      }
      if (attempted) attempted.revision = revision
      // 只接受官方提交事件作为确认。回执丢失时保留草稿，禁止自动重发。
      for (let i = 0; i < 12 && !disposed; i++) {
        await delay(250)
        await refresh()
        if (!latest) break
        if (latest.submitted === sendId) return true
      }
      throw new Error()
    } catch {
      unconfirmed = attempted
      if (unconfirmed) update({ writable: false, canCyclePermission: false })
      actionError = stop ? t('无法确认停止，请切到终端检查。')
        : permission ? t('未能确认权限模式切换，请在终端查看当前模式。')
        : command ? t('无法确认命令是否已执行，请先检查终端，避免重复操作。')
        : t('未确认发送，草稿已保留。请先检查终端，避免重复发送。')
      return false
    } finally {
      update({ sending: false, permissionTarget: undefined, error: actionError ?? state.error })
      if (!disposed && visible && (!permission || actionError)) void refresh()
    }
  }

  return {
    start() {
      if (started || disposed) return
      started = true
      onState(state)
      if (visible) void poll()
    },
    setVisible(next) {
      if (disposed || visible === next) return
      visible = next
      if (!visible) {
        pauseQueue()
        pickerSession = modelNotice = undefined
        update({ picker: undefined, commandNotice: undefined, effort: undefined, fastMode: undefined })
      }
      generation++
      clearTimeout(timer)
      if (visible && started) void poll()
    },
    dispose() { disposed = true; clearTimeout(timer) },
    send: (text, images = [], onLateConfirmation) => submit(text, { images, onLateConfirmation }),
    async setModelOption(model, setting) {
      if (!model || model !== state.model) return false
      const command = 'effort' in setting ? '/effort' : setting.fastMode ? '/fast on' : '/fast off'
      return submit(command, { setting })
    },
    pickCommand: (choice) => pickCommand(choice),
    setPermissionMode: (mode) => submit('', { permission: mode }),
    async stop() { await submit('', { stop: true }) },
    earlier: () => refresh(true),
    enqueue(text) {
      if (disposed || !visible || !state.canQueue || state.sending || state.queuePaused || !latest?.queueTurn ||
          !text.trim() || /^[!/]/u.test(text.trimStart())) return false
      queuedTurn = latest.queueTurn
      update({ queued: [...(state.queued ?? []), text] })
      return true
    },
    removeQueued(index) {
      if (disposed || state.sending || !state.queued?.[index]) return
      const queued = state.queued.filter((_, i) => i !== index)
      if (!queued.length) queuedTurn = undefined
      update({ queued, queuePaused: !!queued.length && state.queuePaused })
    },
  }
}
