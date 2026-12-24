import { skillBadgeLabel, t } from '@qn/codex-client'
import { Suggestions } from '../features/composer/Suggestions'
import type { SlashItem } from '../lib/attachments'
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
        <SlashOption key={item.id} item={item} index={index} selected={index === active} onHover={onHover} onChoose={onChoose} />
      ))}
      {loading && items.length > 0 && !items.some((item) => item.kind === 'skill') && (
        <p className="px-2 py-1.5 text-ui-sm text-qn-muted" role="status">{t('正在加载技能…')}</p>
      )}
    </Suggestions>
  )
}

/** 命令或技能的候选行，聊天输入框与定时任务提示词共用。 */
export function SlashOption({ item, index, selected, id, tabIndex, onHover, onChoose }: {
  item: SlashItem
  index: number
  selected: boolean
  id?: string
  tabIndex?: number
  onHover: (index: number) => void
  onChoose: (item: SlashItem) => void
}) {
  const description = item.reason ?? (item.description || (item.kind === 'native' ? item.scope : undefined))
  return (
    <ListOption
      id={id}
      data-index={index}
      selected={selected}
      tabIndex={tabIndex}
      className="group py-1.5"
      onMouseEnter={() => onHover(index)}
      // 阻止输入框失焦，避免菜单在选择前关闭。
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onChoose(item)}
    >
      <span className="min-w-0 flex-1">
        <span className="block wrap-anywhere text-ui leading-5 text-qn-text">
          /{item.name}
          {item.argumentHint && <span className="ml-1.5 text-ui-sm text-qn-muted">{item.argumentHint}</span>}
        </span>
        {description && (
          <span className="block truncate text-ui-sm leading-4 text-qn-muted group-aria-selected:text-qn-text/85">
            {description}
          </span>
        )}
      </span>
      {item.kind !== 'native' && (
        <span className="shrink-0 rounded-full bg-qn-text/10 px-2 text-ui-xs leading-5 whitespace-nowrap text-qn-text/85">
          {item.kind === 'skill' ? skillBadgeLabel(item.scope) : t('Agent内置')}
        </span>
      )}
    </ListOption>
  )
}
