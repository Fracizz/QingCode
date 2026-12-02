import { useState } from 'react'
import { t } from '@qn/codex-client'
import { sshNodeInstallCommand } from '../../../shared/sshNodeInstall'
import { copyText } from '../lib/clipboard'
import { FeedbackAction } from './FeedbackRow'

export function CopySshNodeInstallCommand({ message }: { message: string | null | undefined }) {
  const [result, setResult] = useState<{ command: string; copied: boolean }>()
  const command = sshNodeInstallCommand(message)
  if (!command) return null
  const label = result?.command === command
    ? result.copied ? t('已复制') : t('复制失败')
    : t('复制命令')

  return (
    <FeedbackAction className="underline underline-offset-2" onClick={async () => {
      setResult({ command, copied: await copyText(command) })
    }}>
      {label}
    </FeedbackAction>
  )
}
