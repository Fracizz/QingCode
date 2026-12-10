import { t } from '@qn/codex-client'
import { copyText } from './client'
import { NativeRequestError } from './native'
import { dismissToast, toast } from './toast'

let latestCopy = 0
let feedbackId = 0

/** 只显示最近一次复制的结果，返回是否复制成功，调用方可据此切换按钮图标。需要操作级反馈时可以保留应用提示。 */
export async function copyWithFeedback(text: string, {
  from,
  success = t('已复制'),
  failure = t('复制失败'),
  showSuccessInApp = false,
}: { from?: HTMLElement; success?: string; failure?: string; showSuccessInApp?: boolean } = {}): Promise<boolean> {
  const request = ++latestCopy
  try {
    const systemFeedback = await (from ? copyText(text, from) : copyText(text))
    if (request !== latestCopy) return true
    if (systemFeedback && !showSuccessInApp) dismissToast(feedbackId)
    else feedbackId = toast(success, { tone: 'ok', key: 'clipboard' })
    return true
  } catch (error) {
    if (request === latestCopy) {
      feedbackId = toast(error instanceof NativeRequestError ? error.message : failure, { tone: 'error', key: 'clipboard' })
    }
    return false
  }
}
