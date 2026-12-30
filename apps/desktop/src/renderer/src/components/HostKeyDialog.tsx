import { ShieldAlert } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { HostKeyPrompt } from '../../../shared/backendApi'
import { Modal } from './ui'

export function HostKeyDialog({
  prompt,
  onRespond,
}: {
  prompt: HostKeyPrompt
  onRespond: (accept: boolean) => void
}) {
  const changed = prompt.kind === 'changed'
  return (
    <Modal
      title={changed ? t('主机指纹发生变化') : t('首次连接主机')}
      width="max-w-xl"
      footer={
        <div className="flex justify-end gap-2">
          <button className="qn-button" type="button" autoFocus={changed} onClick={() => onRespond(false)}>
            {t('取消')}
          </button>
          <button
            className={changed ? 'qn-button-subtle text-qn-danger' : 'qn-button'}
            type="button"
            onClick={() => onRespond(true)}
          >
            {changed ? t('仍然信任并连接') : t('信任并连接')}
          </button>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="flex items-start gap-2 text-ui-sm leading-5">
          <ShieldAlert size={16} className={changed ? 'text-qn-danger' : 'text-qn-warn'} />
          <span className={changed ? 'text-qn-danger' : 'text-qn-text'}>
            {changed
              ? t('这个地址可能已指向另一台机器，也可能是原主机重装或更换了密钥。为防范中间人攻击，未核实新指纹前请取消连接。')
              : t('首次连接该主机，请核对指纹后再信任。')}
          </span>
        </div>
        <div className="rounded-lg bg-qn-inset p-3 text-ui-sm">
          <div className="text-qn-muted">
            {t('主机：{host}:{port}', { host: prompt.host, port: prompt.port })}
          </div>
          {changed && prompt.previous && (
            <div className="mt-2">
              <div className="text-qn-muted">{t('已保存的指纹')}</div>
              <code className="mt-1 block break-all font-mono text-ui-sm text-qn-danger">
                {prompt.previous}
              </code>
            </div>
          )}
          <div className="mt-2">
            <div className="text-qn-muted">{changed ? t('本次收到的指纹') : t('主机指纹（SHA256）')}</div>
            <code className="mt-1 block break-all font-mono text-ui-sm text-qn-text">
              {prompt.fingerprint}
            </code>
          </div>
        </div>
        {changed && (
          <p className="text-ui-sm leading-5 text-qn-muted">
            {t('继续连接会保留原有项目和信任。如果已换机，请在「工作区 → ⋯ → 项目管理」中按主机筛选，手动删除旧项目。磁盘文件会保留。')}
          </p>
        )}
      </div>
    </Modal>
  )
}
