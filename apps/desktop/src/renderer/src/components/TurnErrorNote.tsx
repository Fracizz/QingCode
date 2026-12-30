import { useId, useMemo, useState } from 'react'
import { Check, CircleAlert, Copy, Play } from 'lucide-react'
import { interruptedErrorTitle, t, turnErrorPreview, turnRetryLabel, type TurnRetry } from '@qn/codex-client'
import type { ContinueAction } from './UserMessage'
import { FeedbackClose, useNoticeDismissal } from './FeedbackRow'
import { WebLink } from '../features/files/LinkMenu'
import { copyText } from '../lib/clipboard'
import { describeTurnError, splitLinks } from '../lib/turnError'

type TurnErrorProps = { error?: string; retrying?: boolean; retry?: TurnRetry; interrupted?: boolean; continueAction?: ContinueAction }

export function TurnErrorNote({ attention, entryKey, ...props }: TurnErrorProps & { attention?: boolean; entryKey?: string }) {
  const { hidden, dismiss, reveal } = useNoticeDismissal((props.retrying ? 'retry:' : 'error:') + (props.error ?? ''))
  if (hidden && !attention) return null
  // 从「待处理」定位错误时，重新展开用户收起的详情。
  return (
    <div className={entryKey || hidden ? undefined : 'mt-4'} data-chat-entry={entryKey}
      data-chat-attention={attention ? 'turn-error' : undefined} tabIndex={attention ? -1 : undefined}
      onFocus={hidden ? reveal : undefined}>
      {!hidden && <TurnErrorDetails {...props} onClose={dismiss} />}
    </div>
  )
}

function TurnErrorDetails({ error, retrying = false, retry, interrupted, continueAction, onClose }: TurnErrorProps & { onClose: () => void }) {
  const view = useMemo(() => describeTurnError(error ?? ''), [error])
  const [copied, setCopied] = useState(false)
  const [expandedError, setExpandedError] = useState<string>()
  const contentId = useId()
  const title = retrying ? turnRetryLabel(retry) : interrupted || continueAction ? interruptedErrorTitle(error) : view.title
  const preview = turnErrorPreview(view.raw)
  const expanded = expandedError === view.raw
  const collapsed = preview !== undefined && !expanded
  // 原文和说明一致时共用一段文字，有链接时保留完整地址。
  const hasRaw = view.raw !== view.detail
  const tone = retrying ? 'text-qn-warn' : 'text-qn-danger'

  const copy = async () => {
    if (await copyText(view.raw)) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    }
  }

  return (
    <div role={retrying ? 'status' : 'alert'} className={`rounded-lg px-3 py-2.5 text-ui leading-5 ${retrying ? 'bg-qn-warn/10' : 'bg-qn-danger/10'}`}>
      <div className="flex items-start gap-2">
        <CircleAlert size={15} className={`mt-0.5 shrink-0 ${tone}`} aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className={`font-medium ${tone}`}>{title}</span>
            {view.status !== undefined && (
              <span className={`rounded bg-current/10 px-1.5 font-mono text-ui-xs leading-5 ${tone}`}>
                {view.status}
              </span>
            )}
            {view.hint && <span className="text-ui-sm text-qn-warn">{view.hint}</span>}
          </div>
          <div id={contentId}>
            {view.detail && !collapsed && (
              <p className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere text-qn-text/80">
                {splitLinks(view.detail).map((seg, i) =>
                  seg.kind === 'link' ? (
                    <WebLink
                      key={i}
                      href={seg.url}
                      data-qn-tip={seg.url}
                      className="text-qn-accent underline underline-offset-2 hover:opacity-80"
                    >
                      {hasRaw ? seg.label : seg.url}
                    </WebLink>
                  ) : (
                    <span key={i}>{seg.text}</span>
                  ),
                )}
              </p>
            )}
            {(collapsed || hasRaw) && (
              <pre aria-label={t('原始错误')} className={`qn-scroll mt-1.5 whitespace-pre-wrap wrap-anywhere rounded-md bg-qn-inset px-2 py-1.5 font-mono text-ui-xs leading-4 text-qn-text ${collapsed ? 'line-clamp-4' : 'max-h-40 overflow-auto'}`}>
                {collapsed ? preview : view.raw}
              </pre>
            )}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-sm text-qn-muted">
            {continueAction && <button type="button" {...continueAction}
              className="qn-button-subtle inline-flex items-center gap-1 whitespace-nowrap">
              <Play size={12} aria-hidden />{t('继续')}
            </button>}
            {preview !== undefined && (
              <button type="button" className="hover:text-qn-text" aria-expanded={expanded} aria-controls={contentId}
                onClick={() => setExpandedError(expanded ? undefined : view.raw)}>
                {expanded ? t('收起') : t('展开全文')}
              </button>
            )}
            {error && <button type="button" className="inline-flex items-center gap-1 hover:text-qn-text" onClick={() => void copy()}>
              {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
              {copied ? t('已复制') : t('复制错误')}
            </button>}
          </div>
        </div>
        <FeedbackClose onClose={onClose} />
      </div>
    </div>
  )
}
