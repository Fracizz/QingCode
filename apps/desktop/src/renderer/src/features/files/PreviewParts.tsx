import { t } from '@qn/codex-client'

/** 单元格和节点最多写进页面的字数，完整内容在提示里查看。 */
const MAX_INLINE_CHARS = 1000
const MAX_TIP_CHARS = 20_000

export function inlineText(text: string): string {
  return text.length > MAX_INLINE_CHARS ? `${text.slice(0, MAX_INLINE_CHARS)}…` : text
}

/** 只给显示不全的文字加提示。共享提示在 document 上读取属性，晚于这里的 React 事件。 */
export function tipWhenClipped(element: HTMLElement, text: string): void {
  if (element.scrollWidth <= element.clientWidth && !text.includes('\n')) {
    delete element.dataset.qnTip
    return
  }
  element.dataset.qnTip = text.length > MAX_TIP_CHARS
    ? `${text.slice(0, MAX_TIP_CHARS)}…\n${t('内容过长，完整内容请查看源码')}`
    : text
}

/** 大文件只读取了前一部分时，说明预览范围并提供继续加载。 */
export function PartialFileBar({ label, busy, onLoadMore }: { label: string; busy?: boolean; onLoadMore: () => void }) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-t border-qn-border px-3 py-1.5 text-ui-sm text-qn-muted">
      <span>{label}</span>
      <button type="button" disabled={busy} onClick={onLoadMore}
        className="shrink-0 rounded-md px-2 py-0.5 text-qn-accent hover:bg-qn-hover disabled:opacity-50">
        {busy ? t('加载中…') : t('加载更多')}
      </button>
    </div>
  )
}
