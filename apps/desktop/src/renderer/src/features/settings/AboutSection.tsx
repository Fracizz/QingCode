import { getLocale, t } from '@qn/codex-client'
import { appReleasePages, githubRepositoryUrl, orderUpdateSources } from '../../../../../../../packages/protocol/src/appUpdates'
import { WebLink } from '../files/LinkMenu'
import { useSettings } from './settingsStore'
import { InfoBlock, SettingRow } from './fields'
import { UpdateSettings } from './UpdateSettings'

export function AboutSection({ visible }: { visible: (id: string) => boolean }) {
  const appInfo = useSettings((state) => state.appInfo)
  const showAbout = visible('about')

  return (
    <div>
      {showAbout && (
        <SettingRow title={t('应用名称与版本')}>
          <div className="text-ui text-qn-text">
            {appInfo?.name ?? 'QingCode Next'}
            <span className="ml-2 font-mono text-ui-sm text-qn-muted">
              v{appInfo?.version ?? '—'}
            </span>
          </div>
        </SettingRow>
      )}
      <UpdateSettings visible={visible} />
      {showAbout && (
        <>
          <SettingRow title={t('发行版下载')}>
            <div className="flex flex-wrap gap-2 sm:justify-end">
              {orderUpdateSources(appReleasePages, getLocale()).map(({ source, url }) => (
                <WebLink key={source} className="qn-button-subtle" href={url}>{source}</WebLink>
              ))}
            </div>
          </SettingRow>
          <SettingRow title={t('项目仓库')}>
            <WebLink className="qn-button-subtle" href={githubRepositoryUrl}>{t('访问 GitHub')}</WebLink>
          </SettingRow>

          <div className="mt-3 space-y-2.5">
            <InfoBlock title={t('第三方声明')}>
              {t('QingCode Next 是独立的第三方客户端，与 OpenAI 和 Anthropic 无隶属关系。应用驱动用户自行安装的官方 Agent，认证由官方程序处理，用量计入用户自己的账号。')}
            </InfoBlock>
            <InfoBlock title={t('开源组件')}>
              {t('使用 React、Electron、Radix Primitives、Tailwind CSS、lucide-react、zustand 等开源组件，各组件按其自身的开源许可证使用。')}
            </InfoBlock>
          </div>
        </>
      )}
    </div>
  )
}
