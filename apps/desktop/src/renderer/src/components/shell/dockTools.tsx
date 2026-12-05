import { t } from '@qn/codex-client'
import { CalendarClock, FolderTree, GitBranch, Play, Search } from 'lucide-react'
import type { ReactNode } from 'react'
import type { DockTool } from '../../store/dock'

export const DOCK_TOOLS: Array<{ id: DockTool; label: string; hint: string; icon: ReactNode }> = [
  { id: 'explorer', label: t('资源管理器'), hint: 'Ctrl Shift E', icon: <FolderTree size={15} /> },
  { id: 'search', label: t('搜索'), hint: 'Ctrl Shift F', icon: <Search size={15} /> },
  { id: 'git', label: t('源代码管理'), hint: 'Ctrl Shift G', icon: <GitBranch size={15} /> },
  { id: 'run', label: t('运行'), hint: 'Ctrl Shift R', icon: <Play size={15} /> },
  { id: 'schedule', label: t('定时任务'), hint: 'Ctrl Shift Y', icon: <CalendarClock size={15} /> },
]
