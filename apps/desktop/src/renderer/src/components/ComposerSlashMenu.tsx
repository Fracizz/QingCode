import { t } from '@qn/codex-client'
import { Blocks } from 'lucide-react'
import { Suggestions } from '../features/composer/Suggestions'
import type { SlashItem } from '../lib/attachments'
import { cn } from '../lib/cn'
import { ListOption } from './ListOption'
import { EmptyState } from './ui'

export function SlashMenu({
  items,
  active,
  loading,
  onHover,
  onChoose,
}: {
  items: SlashItem[]
  active: number
  loading?: boolean
  onHover: (index: number) => void
  onChoose: (item: SlashItem) => void
}) {
  return (
    <Suggestions label={t('命令与技能')} active={active} confirmHint={t('确认')} listClassName="space-y-0.5">
      {items.length === 0 && (
        <EmptyState className="py-3 leading-5">
          {loading ? t('正在加载技能…') : t('没有匹配的命令或技能')}
        </EmptyState>
      )}
      {items.map((item, index) => (
        <ListOption
          key={item.id}
          data-index={index}
          selected={index === active}
          className="group gap-2.5 py-1.5"
          onMouseEnter={() => onHover(index)}
          // 阻止输入框失焦，避免菜单在选择前关闭。
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onChoose(item)}
        >
          <span
            aria-hidden
            className={cn(
              'flex size-7 shrink-0 items-center justify-center rounded-md',
              item.kind === 'skill' ? 'bg-qn-brand/10 text-qn-brand' : 'bg-qn-fg/[0.06] text-qn-muted',
            )}
          >
            {item.kind === 'skill'
              ? <Blocks size={16} />
              : <span className="text-[13px] font-semibold leading-none">/</span>}
          </span>
          <span className="min-w-0 flex-1">
            <span className={cn(
              'block wrap-anywhere text-ui leading-5 text-qn-text',
              item.kind === 'skill' && 'font-mono font-semibold',
            )}>
              /{item.name}
              {item.argumentHint && <span className="ml-1.5 text-ui-sm text-qn-muted">{item.argumentHint}</span>}
            </span>
            {item.description && (
              <span className="block truncate text-ui-sm leading-4 text-qn-muted group-aria-selected:text-qn-text/85">
                {item.reason ?? item.description}
              </span>
            )}
          </span>
          {item.scope && (
            <span className="max-w-1/4 shrink-0 truncate rounded-md bg-qn-fg/[0.06] px-1.5 py-0.5 text-ui-xs text-qn-muted group-hover:text-qn-text group-aria-selected:text-qn-text">
              {item.scope}
            </span>
          )}
        </ListOption>
      ))}
    </Suggestions>
  )
}
