import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { matchCommandText } from '../features/palette/match'
import { cn } from '../lib/cn'
import { ListOption } from './ListOption'
import { PopoverContent, PopoverRoot, PopoverTrigger } from './primitives'
import { SearchField } from './SearchField'

export type SearchSelectOption = { value: string; label: string; description?: string }

export function revealActiveOption(list: HTMLDivElement | null) {
  const option = list?.querySelector<HTMLElement>('[aria-selected="true"]')
  if (!list || !option) return
  const top = option.offsetTop
  const bottom = top + option.offsetHeight
  if (top < list.scrollTop) list.scrollTop = top
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
}

/** 带搜索框的下拉选择：按名称和说明模糊匹配，名称命中的排在前面。 */
export function SearchSelect({ label, options, value, placeholder, searchLabel, searchPlaceholder, emptyText, disabled,
  align = 'start', defaultOpen = false, contentClassName, onOpen, onValueChange }: {
  label: string
  options: readonly SearchSelectOption[]
  value: string
  placeholder?: string
  searchLabel: string
  searchPlaceholder: string
  emptyText: string
  disabled?: boolean
  align?: 'start' | 'end'
  defaultOpen?: boolean
  contentClassName?: string
  onOpen?: () => void
  onValueChange: (value: string) => void
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [query, setQuery] = useState('')
  const [highlighted, setHighlighted] = useState<string | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const valueId = `${listId}-value`
  const term = query.trim()
  const results = useMemo(() => {
    if (!term) return options
    return options.flatMap((option) => {
      const hit = matchCommandText({ title: option.label, keywords: option.description ? [option.description] : [] }, term)
      return hit ? [{ option, score: hit.score }] : []
    }).sort((a, b) => b.score - a.score).map(({ option }) => option)
  }, [options, term])
  const selectedLabel = options.find((option) => option.value === value)?.label ?? value
  const activeValue = highlighted ?? (term ? results[0]?.value : value)
  const activeIndex = Math.max(0, results.findIndex((option) => option.value === activeValue))

  useEffect(() => revealActiveOption(listRef.current), [activeIndex, results])

  const observeList = useCallback((list: HTMLDivElement | null) => {
    if (!list) return
    listRef.current = list
    // 浮层定位后才知道列表的可用高度，此时才能滚到当前选项。
    const observer = new ResizeObserver(() => revealActiveOption(list))
    observer.observe(list)
    return () => {
      observer.disconnect()
      listRef.current = null
    }
  }, [])

  const changeOpen = (next: boolean) => {
    setOpen(next)
    if (next) {
      setQuery('')
      setHighlighted(null)
      onOpen?.()
    }
  }

  const choose = (next: string) => {
    setOpen(false)
    if (next !== value) onValueChange(next)
  }

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const next = activeIndex + (event.key === 'ArrowDown' ? 1 : -1)
      const option = results[Math.max(0, Math.min(next, results.length - 1))]
      if (option) setHighlighted(option.value)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const option = results[activeIndex]
      if (option) choose(option.value)
    }
  }

  return (
    <PopoverRoot open={open} onOpenChange={changeOpen}>
      <PopoverTrigger
        type="button"
        disabled={disabled}
        aria-label={label}
        aria-describedby={valueId}
        className="qn-select-trigger flex min-w-0 items-center justify-between gap-2 text-left"
        onKeyDown={(event) => {
          if (open || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
          event.preventDefault()
          changeOpen(true)
        }}
      >
        <span id={valueId} className={cn('min-w-0 flex-1 truncate', !selectedLabel && 'text-qn-muted')}>{selectedLabel || placeholder}</span>
        <ChevronDown size={14} className="shrink-0 text-qn-muted" aria-hidden />
      </PopoverTrigger>
      <PopoverContent
        aria-label={label}
        align={align}
        sideOffset={4}
        className={cn(
          'flex max-h-[min(320px,var(--radix-popover-content-available-height))] w-(--radix-popover-trigger-width) max-w-(--radix-popover-content-available-width) flex-col overflow-hidden p-1',
          contentClassName,
        )}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          searchRef.current?.focus({ preventScroll: true })
        }}
        onEscapeKeyDown={(event) => {
          if (event.isComposing || event.keyCode === 229) event.preventDefault()
        }}
      >
        <SearchField
          ref={searchRef}
          label={searchLabel}
          placeholder={searchPlaceholder}
          className="m-1 shrink-0"
          boxed
          autoComplete="off"
          spellCheck={false}
          value={query}
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={results.length ? `${listId}-${activeIndex}` : undefined}
          onChange={(event) => {
            setQuery(event.target.value)
            setHighlighted(null)
          }}
          onKeyDown={onSearchKeyDown}
        />
        {results.length === 0 && <p role="status" className="px-2.5 py-2 text-ui-sm text-qn-muted">{emptyText}</p>}
        <div ref={observeList} id={listId} role="listbox" aria-label={label} className="qn-scroll relative min-h-0 overflow-y-auto">
          {results.map((option, index) => (
            <ListOption
              key={option.value}
              id={`${listId}-${index}`}
              selected={index === activeIndex}
              tabIndex={-1}
              className="gap-2 py-1.5"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(option.value)}
            >
              <span className="min-w-0 flex-1 wrap-anywhere">
                {option.label}
                {option.description && <span className="block text-ui-sm text-qn-dim">{option.description}</span>}
              </span>
              {option.value === value && <Check size={14} className="shrink-0" aria-hidden />}
            </ListOption>
          ))}
        </div>
      </PopoverContent>
    </PopoverRoot>
  )
}
