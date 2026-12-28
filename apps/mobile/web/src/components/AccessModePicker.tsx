import { accessOptions, planAccessOption, terminalPermissionHint, terminalPermissionLabel, type AccessMode, type SessionAccessMode, type SessionAccessSelection, type TerminalPermissionMode, t } from '@qn/codex-client'
import { Check, FilePenLine, ListTodo, Shield, ShieldCheck, ShieldOff, type LucideIcon } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { AgentKind } from '../types'
import { Button, Dialog } from './ui'

// 三档各用一个盾牌图标：输入框里只放图标省出宽度，文字只在切换弹窗中显示。
// 完全访问用「盾牌划掉」，与电脑端一致。
type IconMode = SessionAccessMode | TerminalPermissionMode
export const MODE_ICONS: Record<IconMode, LucideIcon> = {
  default: Shield, acceptEdits: FilePenLine, auto: ShieldCheck, fullAccess: ShieldOff, plan: ListTodo,
}

function accessTone(mode: IconMode) {
  if (mode === 'fullAccess') return 'danger'
  if (mode === 'auto' || mode === 'acceptEdits') return 'warn'
  if (mode === 'plan') return 'accent'
}

function AccessTrigger({ mode = 'default', label, description, open, disabled, onClick }: {
  mode?: IconMode; label: string; description?: string; open: boolean; disabled: boolean; onClick: () => void
}) {
  const Icon = MODE_ICONS[mode]
  return (
    <Button variant="ghost" className="qn-access-chip" data-tone={accessTone(mode)}
      aria-label={label} aria-description={description} aria-haspopup="dialog" aria-expanded={open}
      disabled={disabled} onClick={onClick}>
      <Icon size={20} strokeWidth={1.75} absoluteStrokeWidth className="shrink-0" aria-hidden />
    </Button>
  )
}

function AccessOptionRow({ mode, label, hint, selected, disabled, onClick }: {
  mode: IconMode; label: string; hint: string; selected: boolean; disabled?: boolean; onClick: () => void
}) {
  const Icon = MODE_ICONS[mode]
  const tone = accessTone(mode)
  const color = tone === 'danger' ? 'text-qn-danger' : tone === 'warn' ? 'text-qn-warn'
    : tone === 'accent' ? 'text-qn-accent' : 'text-qn-muted'
  return (
    <button type="button" aria-pressed={selected} aria-label={label} aria-description={hint}
      className="qn-row qn-surface gap-3 px-3 py-2 disabled:opacity-50" disabled={disabled} onClick={onClick}>
      <Icon size={18} strokeWidth={1.75} aria-hidden className={`shrink-0 ${color}`} />
      <span className="min-w-0 flex-1 wrap-anywhere">
        <span className={`block text-sm font-medium${tone === 'danger' ? ' text-qn-danger' : ''}`}>{label}</span>
        <span className="block text-xs text-qn-muted">{hint}</span>
      </span>
      <Check size={16} className={`shrink-0 text-qn-accent${selected ? '' : ' invisible'}`} aria-hidden />
    </button>
  )
}

type AccessPickerProps = {
  terminal?: never
  agent: AgentKind
  mode: SessionAccessSelection
  effectiveMode: SessionAccessMode
  inheritedMode?: AccessMode
  supported: boolean
  disabled: boolean
  untrusted?: boolean
  renderTrustDialog?: (close: () => void) => ReactNode
  /** 当前一轮仍在运行：修改从下一轮开始生效，弹窗里说明。 */
  deferred?: boolean
  onChange: (mode: SessionAccessSelection) => void
} | {
  terminal: true
  mode?: TerminalPermissionMode
  supported: boolean
  fullAccessAvailable?: boolean
  /** 启用完全访问会重启当前对话 */
  fullAccessRestart?: boolean
  disabled: boolean
  onChange: (mode: TerminalPermissionMode) => void
}

type AccessChoice = {
  mode: IconMode
  label: string
  hint: string
  disabled?: boolean
  warning?: string
  select: () => void
}

// 结构化对话的总控继承、完全访问确认与 CLI 原生档位分别处理；弹层只渲染当前可用的选择。
function pickerChoices(props: AccessPickerProps): AccessChoice[] {
  if (props.terminal) {
    return accessOptions.claude.map((option) => {
      const unavailable = option.mode === 'fullAccess' && props.fullAccessAvailable === false && !props.fullAccessRestart
      return {
        ...option,
        hint: unavailable ? t('当前 Claude 对话未开放完全访问。') : terminalPermissionHint(option.mode),
        disabled: !props.supported || unavailable,
        warning: option.mode !== props.mode ? option.warning : undefined,
        select: () => { if (option.mode !== props.mode) props.onChange(option.mode) },
      }
    })
  }
  return accessOptions[props.agent].map((option) => {
    // 与总控相同的档位恢复跟随；总控未知时保持显式选择。
    const next = option.mode === props.inheritedMode ? 'inherit' : option.mode
    return {
      ...option,
      disabled: !props.supported && option.mode !== 'default',
      warning: next !== 'inherit' && next !== props.mode ? option.warning : undefined,
      select: () => { if (next !== props.mode) props.onChange(next) },
    }
  })
}

export function AccessModePicker(props: AccessPickerProps) {
  const untrusted = !props.terminal && !!props.untrusted
  const disabled = props.disabled || (untrusted && !props.renderTrustDialog)
  const deferred = !props.terminal && props.deferred
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState<IconMode | null>(null)
  const available = pickerChoices(props)
  const mode = props.terminal ? props.mode : untrusted ? 'default' : props.effectiveMode
  const current = mode === 'plan' ? planAccessOption : available.find((option) => option.mode === mode)
  const pending = available.find((option) => option.mode === confirm && option.warning)
  const close = () => {
    setOpen(false)
    setConfirm(null)
  }
  useEffect(() => { close() }, [disabled, untrusted])
  if (!props.terminal && !current) return null
  const label = props.terminal ? t('权限设置') : t('访问模式：{label}', {
    label: props.untrusted ? t('项目未信任') : props.mode === 'inherit'
      ? t('{label}（跟随总控）', { label: current!.label }) : current!.label,
  })
  const select = (action: () => void) => {
    close()
    action()
  }

  return (
    <>
      <AccessTrigger mode={mode} label={label} open={open && !disabled}
        description={props.terminal && props.mode ? terminalPermissionLabel(props.mode) : undefined}
        disabled={disabled} onClick={() => setOpen(true)} />
      {open && !disabled && (untrusted ? props.renderTrustDialog?.(close) : (
        <Dialog title={pending ? t('启用{label}？', { label: pending.label }) : t('访问模式')} onClose={close}>
          {pending ? (
            <>
              <p className="mb-4 text-sm">{pending.warning} {deferred ? t('仅应用于当前对话，从下一轮开始生效。') : t('仅应用于当前对话。')}</p>
              {props.terminal && <p className="mb-4 text-sm text-qn-muted">{props.fullAccessRestart
                ? t('启用会重启当前对话：Claude 将退出并在原终端续接，历史保留，正在后台运行的任务会结束。')
                : t('此模式需要在 Claude CLI 启动时已开放。')}</p>}
              <div className="flex justify-end gap-2">
                <Button onClick={() => setConfirm(null)}>{t('取消')}</Button>
                <Button
                  variant="danger"
                  className="bg-qn-danger-button text-qn-danger-button-text enabled:hover:bg-qn-danger-button-active enabled:active:bg-qn-danger-button-active"
                  disabled={disabled || pending.disabled}
                  onClick={() => select(pending.select)}
                >{props.terminal && props.fullAccessRestart ? t('重启并启用') : t('启用')}</Button>
              </div>
            </>
          ) : (
            <div className="space-y-2">
              {props.terminal && !props.supported && <p className="text-xs text-qn-muted">{t('请在终端中切换权限模式')}</p>}
              {!props.terminal && !props.supported && <p className="text-xs text-qn-muted">{t('当前电脑或目标服务版本暂不支持对话权限覆盖。')}</p>}
              {deferred && <p className="text-xs text-qn-muted">{t('本轮仍在运行，修改从下一轮开始生效。')}</p>}
              <div className="qn-sheet-options gap-2">
                {available.map((option) => (
                  <AccessOptionRow key={option.mode} mode={option.mode} label={option.label} hint={option.hint}
                    selected={option.mode === mode} disabled={disabled || option.disabled}
                    onClick={() => option.warning ? setConfirm(option.mode) : select(option.select)} />
                ))}
              </div>
            </div>
          )}
        </Dialog>
      ))}
    </>
  )
}

/**
 * pi 原生没有审批机制（docs/agent-adapters.md）：不能伪造档位切换，但要如实提示。
 * 输入框里与其它 Agent 一样只放红色「盾牌划掉」图标，省出宽度给模型名；点开看完整说明。
 */
export function NoApprovalNotice() {
  const [open, setOpen] = useState(false)
  const label = t('无审批：工具直接执行')
  return (
    <>
      <Button variant="ghost" className="qn-access-chip" data-tone="danger"
        aria-label={label} aria-haspopup="dialog" aria-expanded={open} title={label} onClick={() => setOpen(true)}>
        <ShieldOff size={20} strokeWidth={1.75} absoluteStrokeWidth className="shrink-0" aria-hidden />
      </Button>
      {open && (
        <Dialog title={t('访问模式')} onClose={() => setOpen(false)}>
          <div className="qn-row qn-surface gap-3 px-3 py-2">
            <ShieldOff size={18} strokeWidth={1.75} className="shrink-0 text-qn-danger" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-qn-danger">{label}</span>
              <span className="block text-xs text-qn-muted">{t('Pi 不经审批直接执行工具')}</span>
            </span>
          </div>
        </Dialog>
      )}
    </>
  )
}
