import { ShieldQuestionMark } from 'lucide-react'
import { t } from '@qn/codex-client'
import { Modal } from './ui'

/** 新增项目时询问是否信任：未信任的项目禁用运行配置，Agent 只能用默认权限。 */
export function TrustProjectDialog({
  paths,
  onChoose,
  onClose,
}: {
  paths: readonly string[]
  onChoose: (trusted: boolean) => void
  onClose: () => void
}) {
  return (
    <Modal
      title={paths.length > 1 ? t('信任这 {count} 个项目？', { count: paths.length }) : t('信任此项目？')}
      width="max-w-md"
      onClose={onClose}
      footer={
        <div className="flex justify-end gap-2">
          {/* 默认焦点放在「不信任」，避免误按回车直接授予信任。 */}
          <button className="qn-button-subtle" type="button" autoFocus onClick={() => onChoose(false)}>
            {t('暂不信任')}
          </button>
          <button className="qn-button" type="button" onClick={() => onChoose(true)}>
            {t('信任')}
          </button>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="flex items-start gap-2 text-ui-sm leading-5 text-qn-text">
          <ShieldQuestionMark size={16} className="mt-0.5 shrink-0 text-qn-warn" aria-hidden />
          <span>{t('只信任你了解来源的项目。未信任的项目不能启动运行配置，Agent 只能以「请求批准」模式工作。之后可从项目菜单授予信任。')}</span>
        </div>
        <div className="qn-scroll max-h-48 space-y-1 overflow-y-auto break-all rounded-md bg-qn-code px-3 py-2 font-mono text-ui-sm text-qn-muted">
          {paths.map((path) => <div key={path}>{path}</div>)}
        </div>
      </div>
    </Modal>
  )
}
