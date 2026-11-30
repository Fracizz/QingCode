import { t } from '@qn/codex-client'
import { appReleasePages } from '../../../../../../../packages/protocol/src/appUpdates'
import { checkForAppUpdates } from '../updates/AppUpdateDialog'
import { useSettings } from './settingsStore'
import { InfoBlock, SettingRow } from './fields'

export function AboutSection() {
  const appInfo = useSettings((state) => state.appInfo)

  return (
    <div>
      <SettingRow title={t('应用名称与版本')}>
        <div className="text-ui text-qn-text">
          {appInfo?.name ?? 'QingCode Next'}
          <span className="ml-2 font-mono text-ui-sm text-qn-muted">
            v{appInfo?.version ?? '—'}
          </span>
        </div>
      </SettingRow>
      {window.qn?.platform === 'win32' && window.qn.updates && (
        <SettingRow title={t('软件更新')}>
          <button type="button" className="qn-button-subtle" onClick={checkForAppUpdates}>{t('检查更新')}</button>
        </SettingRow>
      )}
      <SettingRow title={t('发行版下载')}>
        <div className="flex flex-wrap gap-2">
          {appReleasePages.map(({ source, url }) => (
            <a key={source} className="qn-button-subtle" href={url} target="_blank" rel="noreferrer">{source}</a>
          ))}
        </div>
      </SettingRow>

      <div className="mt-3 space-y-2.5">
        <InfoBlock title={t('第三方声明')}>
          {t('QingCode Next 是第三方客户端，与 OpenAI、Anthropic 无隶属关系；所有用量计入用户自己的账号。 应用只驱动用户自己已安装、已登录的官方 Agent，不提供登录流程、不保存凭据。')}
        </InfoBlock>
        <InfoBlock title={t('开源组件')}>
          {t('使用 React、Electron、Radix Primitives、Tailwind CSS、lucide-react、zustand 等开源组件； 各组件的许可证清单将在发版前整理补充。')}
        </InfoBlock>
      </div>
    </div>
  )
}
