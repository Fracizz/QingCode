import { Check, MessageCircleQuestion, PenLine, ShieldAlert } from 'lucide-react'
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
  return <label className={`qn-input qn-answer-field flex items-center gap-2.5 px-3 py-1.5 ${className}`}>
    {choice && (String(value ?? '').trim() ? <ChoiceMark selected /> : <PenMark />)}
    <input className="min-w-0 flex-1 bg-transparent text-ui-md outline-none placeholder:text-qn-muted" value={value} {...props} />
  </label>
}

/** 标记放在文字左侧，选中时用强调色实心填充，和主按钮同色。 */
function ChoiceMark({ selected, square }: { selected?: boolean; square?: boolean }) {
  return <span aria-hidden className={`inline-flex size-4 shrink-0 items-center justify-center border ${square ? 'rounded-sm' : 'rounded-full'} ${
    selected ? 'border-qn-accent bg-qn-accent text-qn-bg' : 'border-qn-outline-hover'}`}>
    {selected && <Check size={11} strokeWidth={3.5} />}
  </span>
}

const PenMark = () => <span className="inline-flex size-4 shrink-0 items-center justify-center text-qn-muted" aria-hidden><PenLine size={14} /></span>

export function ChatQuestionOption({ mobile, role, selected, custom, label, description, disabled, onClick }: Appearance & {
  role?: 'radio' | 'checkbox'
  /** 点击后改为自行输入，用笔形代替选择标记。 */
  custom?: boolean
  selected?: boolean
  label: string
  description?: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    // 选项整行保持稳定，勾选只改变底色与标记。
    <button type="button" role={role} aria-checked={role ? !!selected : undefined} disabled={disabled}
      className={mobile ? 'qn-choice w-full'
        : 'flex w-full items-start gap-2.5 rounded-lg bg-qn-fg/6 px-3 py-1.5 text-left transition-colors enabled:hover:bg-qn-fg/10 disabled:opacity-60 aria-checked:bg-qn-accent/16 enabled:hover:aria-checked:bg-qn-accent/20'}
      onClick={onClick}>
      {(role || custom) && <span className={`flex shrink-0 items-center ${mobile ? 'h-5' : 'h-6'}`}>
        {role ? <ChoiceMark selected={selected} square={role === 'checkbox'} /> : <PenMark />}
      </span>}
      <span className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">
        <span className={mobile ? 'block text-compact leading-5' : 'block text-ui-md leading-6'}>{label}</span>
        {description && <span className={mobile ? 'block text-xs text-qn-muted' : 'block text-ui-sm leading-5 text-qn-text/80'}>{description}</span>}
      </span>
    </button>
  )
}
