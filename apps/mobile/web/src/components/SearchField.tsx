import { t } from '@qn/codex-client'
import { Search, X } from 'lucide-react'
import { useRef } from 'react'

export function SearchField({ label, placeholder = label, query, onChange, className = '', scope }: {
  label: string
  placeholder?: string
  query: string
  onChange: (value: string) => void
  className?: string
  scope?: { content: boolean; onChange: (content: boolean) => void }
}) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <div className={`qn-search ${className}`}>
      <label>
        <Search size={18} strokeWidth={1.75} aria-hidden />
        <input ref={input} type="search" value={query} aria-label={label} placeholder={placeholder}
          onKeyDown={(event) => {
            // 外接键盘先清空关键词，第二次 Esc 才交给外层抽屉。
            if (event.key !== 'Escape' || !query || event.nativeEvent.isComposing) return
            event.preventDefault()
            event.stopPropagation()
            onChange('')
          }}
          onChange={(event) => onChange(event.target.value)} />
      </label>
      {query && (
        <button type="button" aria-label={t('清空搜索')} onClick={() => { onChange(''); input.current?.focus() }}>
          <X size={17} aria-hidden />
        </button>
      )}
      {scope && (
        <div className="qn-segment qn-search-scope" role="group" aria-label={t('搜索范围')}>
          {([false, true] as const).map((content) => (
            <button type="button" key={String(content)} aria-pressed={scope.content === content}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                scope.onChange(content)
                // 触屏切换后可直接输入，键盘操作则保留按钮焦点。
                if (event.detail && !query.trim()) input.current?.focus({ preventScroll: true })
              }}>
              <span>{content ? t('正文') : t('标题')}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
