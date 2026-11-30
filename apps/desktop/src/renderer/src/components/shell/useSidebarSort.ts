import { useState, type ComponentProps, type DOMAttributes, type DragEvent } from 'react'
import type { ListPlacement } from '../../lib/listOrder'

type Row = { id: string; group: number }
type Drop = { id: string; placement: ListPlacement }
export const PROJECT_DRAG_TYPE = 'application/x-qingcode-project'
export const THREAD_DRAG_TYPE = 'application/x-qingcode-thread'
export type SidebarSortProps = Pick<DOMAttributes<HTMLElement>, 'onDragStart' | 'onDragEnd' | 'onKeyDown'>

/** 项目和对话使用不同拖放类型，并且只允许在同一优先级内移动。 */
export function useSidebarSort(rows: readonly Row[], dragType: string, move: (id: string, anchorId: string, placement: ListPlacement) => void) {
  const [draggedId, setDraggedId] = useState<string | null>(null)
  const [drop, setDrop] = useState<Drop | null>(null)
  const groups = new Map(rows.map(({ id, group }) => [id, group]))

  function clear() {
    setDraggedId(null)
    setDrop(null)
  }

  function locate(event: DragEvent<HTMLDivElement>, id: string): Drop | null {
    if (!draggedId || draggedId === id || !event.dataTransfer.types.includes(dragType) || groups.get(draggedId) !== groups.get(id)) return null
    const rect = event.currentTarget.getBoundingClientRect()
    return { id, placement: event.clientY < rect.top + rect.height / 2 ? 'before' : 'after' }
  }

  function handle(index: number): SidebarSortProps | undefined {
    const { id, group } = rows[index]!
    const previous = rows[index - 1]
    const next = rows[index + 1]
    if (previous?.group !== group && next?.group !== group) return undefined

    return {
      onDragStart: (event) => {
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData(dragType, id)
        setDraggedId(id)
      },
      onDragEnd: clear,
      onKeyDown: (event) => {
        if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (event.key === 'ArrowUp' && previous?.group === group) {
          event.preventDefault()
          move(id, previous.id, 'before')
        } else if (event.key === 'ArrowDown' && next?.group === group) {
          event.preventDefault()
          move(id, next.id, 'after')
        }
      },
    }
  }

  function zone(id: string): Pick<ComponentProps<'div'>, 'onDragOver' | 'onDragLeave' | 'onDrop'> {
    return {
      onDragOver: (event) => {
        if (!draggedId) return
        const target = locate(event, id)
        if (target) {
          event.preventDefault()
          event.dataTransfer.dropEffect = 'move'
        }
        setDrop((current) => current?.id === target?.id && current?.placement === target?.placement ? current : target)
      },
      onDragLeave: (event) => {
        if (!draggedId || (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) return
        setDrop((current) => current?.id === id ? null : current)
      },
      onDrop: (event) => {
        const target = locate(event, id)
        if (target && draggedId && event.dataTransfer.getData(dragType) === draggedId) {
          event.preventDefault()
          move(draggedId, target.id, target.placement)
          clear()
        }
      },
    }
  }

  return { draggedId, drop, handle, zone }
}
