import type { ReactNode } from 'react'
import { t } from '@qn/codex-client'
import { Check } from 'lucide-react'
import { cn } from '../lib/cn'

/** 直连与 Hub 共用的首次配对引导，高亮第一个未完成的步骤，手机连上后全部打勾。 */
export function PhoneGuide({ steps, paired, children }: {
  steps: { text: string; done: boolean }[]
  paired: boolean
  children?: ReactNode
}) {
  const current = paired ? -1 : steps.findIndex((step) => !step.done)
  return (
    <section aria-label={t('第一次连接手机')} className="rounded-xl bg-qn-inset px-4 py-3">
      <h3 className="text-ui font-medium text-qn-text" aria-live="polite">{paired ? t('手机连上了，现在可以在手机上继续对话') : t('第一次连接手机？照这三步做')}</h3>
      <ol className="mt-2 space-y-1.5 text-ui-sm leading-5 text-qn-muted">
        {steps.map((step, index) => (
          <li key={step.text} className="flex gap-2" aria-current={index === current ? 'step' : undefined}>
            <span aria-hidden className={cn(
              'flex size-5 shrink-0 items-center justify-center rounded-full text-ui-xs',
              index === current ? 'bg-qn-brand text-qn-bg' : 'bg-qn-fg/[0.06] text-qn-muted',
            )}>
              {step.done || paired ? <Check size={12} /> : index + 1}
            </span>
            <span className={cn('min-w-0', index === current && 'text-qn-text')}>{step.text}</span>
          </li>
        ))}
      </ol>
      {children && <div className="mt-2 text-ui-sm leading-5 text-qn-muted">{children}</div>}
    </section>
  )
}
