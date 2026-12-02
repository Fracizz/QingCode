import { t } from '@qn/codex-client'
import { Search, X } from 'lucide-react'
import { useRef } from 'react'

export function SearchField({ label, placeholder = label, query, onChange, className = '' }: {
  label: string
  placeholder?: string
  query: string
  onChange: (value: string) => void
  className?: string
}) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <div className={`qn-search ${className}`}>
      <label>
        <Search size={18} strokeWidth={1.75} aria-hidden />
        <input ref={input} type="search" value={query} aria-label={label} placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)} />
      </label>
      {query && (
        <button type="button" aria-label={t('清空搜索')} onClick={() => { onChange(''); input.current?.focus() }}>
          <X size={17} aria-hidden />
        </button>
      )}
    </div>
  )
}
