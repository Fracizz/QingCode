import { t } from '@qn/codex-client'
import { useTargets } from '../../store/targets'

/** 用运行 QingCode 的电脑上的默认程序打开本机文件，或在文件管理器中显示；失败时提示。返回是否已用默认程序打开。 */
export async function openLocalPath(path: string, mode: 'open' | 'reveal'): Promise<boolean> {
  const result = await window.qn?.openLocalPath?.(path, mode).catch(() => 'failed' as const)
  if (result === 'revealed' && mode === 'open') {
    useTargets.setState({ notice: t('可执行文件不会直接运行，已在文件管理器中显示') })
  } else if (result !== 'opened' && result !== 'revealed') {
    useTargets.setState({ notice: t('无法打开 {path}', { path }) })
  }
  return result === 'opened'
}
