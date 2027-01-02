import { BookOpen, Bug, CircleQuestionMark, ExternalLink } from 'lucide-react'
import { getLocale, t } from '@qn/codex-client'
import { githubRepositoryUrl as repository } from '../../../../../../../packages/protocol/src/appUpdates'
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../../components/primitives'
import { IconButton } from '../../components/ui'

const guides = { zh: '帮助文档.md', en: 'HELP.md' } // i18n-ignore: 仓库文件名

export function HelpMenu() {
  return (
    <Menu>
      <MenuTrigger asChild>
        <IconButton label={t('帮助文档')} className="h-7 w-7">
          <CircleQuestionMark size={16} aria-hidden />
        </IconButton>
      </MenuTrigger>
      <MenuContent side="top">
        <MenuItem icon={<BookOpen size={14} aria-hidden />} onSelect={() => {
          window.open(`${repository}/blob/next/${encodeURIComponent(guides[getLocale()])}`, '_blank', 'noopener,noreferrer')
        }}>{t('在线帮助文档')}</MenuItem>
        <MenuItem icon={<Bug size={14} aria-hidden />} onSelect={() => {
          window.open(`${repository}/issues/new`, '_blank', 'noopener,noreferrer')
        }}>{t('反馈 Bug')}</MenuItem>
        <MenuItem icon={<ExternalLink size={14} aria-hidden />} onSelect={() => {
          window.open(repository, '_blank', 'noopener,noreferrer')
        }}>{t('访问 GitHub')}</MenuItem>
      </MenuContent>
    </Menu>
  )
}
