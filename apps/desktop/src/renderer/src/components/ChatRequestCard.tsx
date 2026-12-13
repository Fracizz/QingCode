import { Check, Circle, MessageCircleQuestion, PenLine, ShieldAlert, Square } from 'lucide-react'
import { useId, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from 'react'

type Appearance = { mobile?: boolean }

export function ChatRequestCard({ mobile, kind, title, status, busy, children, pending, compact, headingAction }: Appearance & {
  kind: 'approval' | 'question'
  title: string
  status?: string
  busy?: boolean
  pending?: boolean
  compact?: boolean
  headingAction?: ReactNode
  children: ReactNode
}) {
  const titleId = useId()
  const question = kind === 'question'
  const Icon = question ? MessageCircleQuestion : ShieldAlert
  return (
    <section className={mobile ? `qn-card qn-approval${compact ? ' qn-approval-compact' : ''}`
      : question ? 'min-w-0 rounded-lg bg-qn-accent/10 p-3' : 'min-w-0 rounded-lg bg-qn-warn/10 p-3'}
      aria-labelledby={titleId} aria-busy={busy || undefined} data-pending-card={pending ? '' : undefined}>
      <div className={`flex items-center gap-2 ${compact ? 'mb-1' : question && !mobile ? 'mb-3' : 'mb-2'}`}>
        <Icon size={mobile ? 16 : 15} className={question ? 'shrink-0 text-qn-accent' : 'shrink-0 text-qn-warn'} aria-hidden />
        <span id={titleId} className={`min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere font-medium ${mobile ? 'text-sm' : 'text-ui-md'}`}>{title}</span>
        {status && <span className={mobile ? 'qn-badge text-qn-warn' : 'inline-flex shrink-0 items-center rounded-md bg-qn-warn/12 px-1.5 text-ui-xs leading-5 text-qn-warn'}
          role={busy ? 'status' : undefined}>{status}</span>}
        {headingAction}
      </div>
      {children}
    </section>
  )
}

export function ChatApprovalDetail({ mobile, children }: Appearance & { children: ReactNode }) {
  return <pre className={mobile
    ? 'qn-pre qn-scroll mb-3 max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere text-xs'
    : 'qn-scroll mb-3 max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg bg-qn-inset p-2 font-mono text-ui-sm leading-5'}>
    {children}
  </pre>
}

export function ChatRequestButton({ mobile, variant, className = '', ...props }: Appearance &
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'danger' | 'default' | 'ghost' }) {
  const style = mobile
    ? `qn-button px-2 text-compact ${variant === 'primary' ? 'qn-button-primary' : variant === 'danger' ? 'qn-button-danger' : variant === 'ghost' ? 'qn-button-ghost' : ''}`
    : variant === 'primary' ? 'qn-button' : variant === 'danger' ? 'qn-button-subtle text-qn-danger' : 'qn-button-subtle'
  return <button type="button" className={`${style} ${className}`} {...props} />
}

export function ChatAnswerField({ mobile, choice, className = '', value, ...props }: Appearance &
  InputHTMLAttributes<HTMLInputElement> & { choice?: boolean }) {
  if (mobile) return <input className={`qn-input qn-answer-field ${className}`} value={value} {...props} />
  return <label className={`qn-input qn-answer-field flex items-center gap-2 px-3 py-2 ${className}`}>
    <input className="min-w-0 flex-1 bg-transparent text-ui-md outline-none placeholder:text-qn-muted" value={value} {...props} />
    {choice && (String(value ?? '').trim()
      ? <Check size={14} strokeWidth={2.75} className="shrink-0 text-qn-ok" aria-hidden />
      : <PenLine size={14} className="shrink-0 text-qn-muted" aria-hidden />)}
  </label>
}

export function ChatQuestionOption({ mobile, role, selected, label, description, disabled, onClick }: Appearance & {
  role?: 'radio' | 'checkbox'
  selected?: boolean
  label: string
  description?: string
  disabled?: boolean
  onClick: () => void
}) {
  const Unchecked = role === 'checkbox' ? Square : Circle
  return (
    // 选项整行保持稳定，勾选只改变底色与标记。
    <button type="button" role={role} aria-checked={role ? !!selected : undefined} disabled={disabled}
      className={mobile ? 'qn-choice w-full' : 'qn-button-subtle flex w-full [--qn-press-scale:1] items-start gap-2 px-3 py-2 text-left aria-checked:bg-qn-nav-selected'}
      onClick={onClick}>
      {mobile && role && selected && <Check size={14} strokeWidth={2.75} className="qn-choice-check" aria-hidden />}
      <span className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">
        <span className={mobile ? 'block text-compact' : 'block text-ui-md'}>{label}</span>
        {description && <span className={mobile ? 'block text-xs text-qn-muted' : 'mt-0.5 block text-ui-sm text-qn-muted'}>{description}</span>}
      </span>
      {!mobile && role && (selected
        ? <Check size={14} strokeWidth={2.75} className="mt-0.5 shrink-0 text-qn-ok" aria-hidden />
        : <Unchecked size={14} className="mt-0.5 shrink-0 text-qn-muted" aria-hidden />)}
    </button>
  )
}
