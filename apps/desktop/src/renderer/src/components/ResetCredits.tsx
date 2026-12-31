import { AccountEmail } from './AccountCard'
import { useId, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { displayedResetCredits, hasQuotaReading, resetCreditExpiry, resetCreditText, t, unlistedResetCredits, type ResetCredit } from '@qn/codex-client'
import type { RateLimitEntry } from '../lib/rateLimitsEntry'
import { useRateLimits } from '../store/rateLimits'
import { Modal } from './ui'

const noticeClass = { ok: 'text-qn-ok', warn: 'text-qn-warn', danger: 'text-qn-danger' }

/** Codex 额度重置卡：查看与使用。使用必须经确认框，不做任何自动兑换。 */
export function ResetCredits({ targetId, entry, opened, now }: {
  targetId: string
  entry: RateLimitEntry | undefined
  opened: boolean
  now: number
}) {
  const consume = useRateLimits((s) => s.consumeResetCredit)
  const cardsId = useId()
  const [showCards, setShowCards] = useState(false)
  // credit 为 null 表示后端没给明细，由 Codex 选卡。
  const [confirm, setConfirm] = useState<{ targetId: string; credit: ResetCredit | null } | null>(null)
  const { summary, stale } = displayedResetCredits(entry?.resetCredits, entry?.cachedResetCredits, now)
  const notice = entry?.resetNotice
  const busy = entry?.resetting === true
  // 有额度但从未读过重置卡时给出提示，避免看起来像没有卡。
  const unread = summary === undefined && hasQuotaReading(entry?.snapshot) && !entry?.loading
  if (!summary && !notice && !unread) return null
  const unlisted = summary ? unlistedResetCredits(summary) : 0
  const pending = confirm?.targetId === targetId ? confirm : null
  const collapsible = (summary?.availableCount ?? 0) > 1
  const expanded = !collapsible || showCards
  const count = summary && t('可用 {count} 张', { count: summary.availableCount })

  const useButton = (credit: ResetCredit | null, label: string) => (
    <button
      type="button"
      className="qn-button-subtle qn-button-sm shrink-0"
      disabled={!opened || busy || stale || credit?.redeeming === true}
      onClick={() => setConfirm({ targetId, credit })}
    >
      {busy || credit?.redeeming ? t('使用中…') : label}
    </button>
  )

  return (
    <section className="mt-2 rounded-lg bg-qn-inset px-3 py-2" aria-label={t('重置卡')}>
      {collapsible ? (
        <button type="button" className="group/disclosure flex w-full items-center justify-between gap-2 rounded-sm text-left focus-visible:outline-qn-outline-hover"
          aria-expanded={expanded} aria-controls={cardsId} onClick={() => setShowCards(!expanded)}>
          <span>{t('重置卡')}</span>
          <span className="flex items-center gap-1.5 text-qn-muted">
            {count}<ChevronDown size={14} className="transition-transform group-hover/disclosure:text-qn-text group-aria-expanded/disclosure:rotate-180" aria-hidden />
          </span>
        </button>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <span>{t('重置卡')}</span>
          {count && <span className="text-qn-muted">{count}</span>}
        </div>
      )}
      <div id={cardsId} hidden={!expanded}>
        {expanded && summary?.credits.map((credit) => {
          const { title, description } = resetCreditText(credit)
          return (
            <div key={credit.id} className="mt-1.5 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate">{title ?? t('额度重置卡')}</div>
                {description && <div className="break-words text-ui-sm text-qn-muted">{description}</div>}
                <div className="text-ui-sm text-qn-muted">{resetCreditExpiry(credit.expiresAt, now)}</div>
              </div>
              {useButton(credit, t('使用'))}
            </div>
          )
        })}
        {expanded && summary && unlisted > 0 && (summary.credits.length === 0
          ? <div className="mt-1.5 flex justify-end">{useButton(null, t('使用一张'))}</div>
          : <div className="mt-1.5 text-ui-sm text-qn-muted">{t('另有 {count} 张未列出明细', { count: unlisted })}</div>)}
      </div>
      {(unread || (stale && summary && summary.availableCount > 0)) && (
        <div className="mt-1.5 text-ui-sm text-qn-muted">
          {unread ? t('重置卡需刷新后查看') : t('这是上次读取的重置卡，刷新后可使用')}
        </div>
      )}
      {notice && <div role="status" className={`mt-1.5 text-ui-sm ${noticeClass[notice.tone]}`}>{notice.text}</div>}
      {pending && (
        <Modal
          title={t('使用重置卡？')}
          width="max-w-sm"
          onClose={() => setConfirm(null)}
          footer={
            <div className="flex justify-end gap-2">
              {/* 默认焦点放在「取消」，避免误按回车直接消耗卡。 */}
              <button type="button" className="qn-button-subtle" autoFocus onClick={() => setConfirm(null)}>{t('取消')}</button>
              <button
                type="button"
                className="qn-button"
                disabled={!opened || busy || stale}
                onClick={() => {
                  setConfirm(null)
                  void consume(targetId, pending.credit?.id ?? null)
                }}
              >
                {t('确认使用')}
              </button>
            </div>
          }
        >
          <p>{t('将消耗 1 张重置卡来重置当前账号的 Codex 额度，使用后无法撤销。')}</p>
          <div className="mt-2 text-qn-muted">
            {pending.credit
              ? <>
                <div>{resetCreditText(pending.credit).title ?? t('额度重置卡')}</div>
                <div>{resetCreditExpiry(pending.credit.expiresAt, now)}</div>
              </>
              : <div>{t('由 Codex 选择下一张可用的卡。')}</div>}
            {entry?.account?.email && <div className="break-all"><AccountEmail key={entry.account.email} email={entry.account.email} /></div>}
          </div>
        </Modal>
      )}
    </section>
  )
}
