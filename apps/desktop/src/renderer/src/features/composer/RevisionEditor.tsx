import { splitSkillTokens } from '@qn/codex-client'
import { useLayoutEffect, useRef, useState, type KeyboardEventHandler } from 'react'
import { useAtomicComposer } from './atomicComposer'

export function RevisionEditor({ value, skills, label, className, disabled, autoFocus, onChange, onKeyDownCapture }: {
  value: string
  skills: readonly { name: string }[]
  label: string
  className: string
  disabled: boolean
  autoFocus?: boolean
  onChange: (value: string) => void
  onKeyDownCapture?: KeyboardEventHandler<HTMLDivElement>
}) {
  const area = useRef<HTMLTextAreaElement>(null)
  const source = useRef<HTMLDivElement>(null)
  const [composing, setComposing] = useState(false)
  const host = useAtomicComposer(area, source)
  useLayoutEffect(() => {
    if (autoFocus) area.current?.focus({ preventScroll: true })
  }, [autoFocus])
  return (
    <div className={`qn-composer-editor qn-revision-editor ${className}`} data-composing={composing || undefined}
      onKeyDownCapture={onKeyDownCapture} onMouseUp={(event) => event.stopPropagation()}>
      <div ref={host} className="qn-atomic-host" />
      <textarea ref={area} aria-label={label} disabled={disabled} value={value} rows={4}
        className="qn-scroll block w-full resize-y overflow-x-hidden wrap-anywhere bg-transparent font-[inherit] outline-none"
        wrap="soft" spellCheck={false} onChange={(event) => onChange(event.target.value)}
        onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} />
      <div ref={source} hidden>
        {splitSkillTokens(value, skills, true).map(({ text, skill }, index) => (
          <span key={index} className={skill ? 'qn-composer-skill-reference' : undefined}
            data-inline-code={skill ? text : undefined}>{text}</span>
        ))}
      </div>
    </div>
  )
}
