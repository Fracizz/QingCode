import { Mic } from 'lucide-react'
import { t } from '@qn/codex-client'
import { useDictation } from '../../../../desktop/src/renderer/src/features/composer/useVoice'
import { Button, Dialog } from './ui'

export function DictationButton({ onInsert }: { onInsert: (text: string) => void }) {
  const voice = useDictation()
  if (!voice) return null
  const { state } = voice
  return <>
    <Button variant="ghost" className="qn-icon-button" aria-label={t('语音输入')} aria-haspopup="dialog" onClick={voice.open}>
      <Mic size={18} aria-hidden />
    </Button>
    {state && <Dialog title={t('语音输入')} onClose={voice.close}>
      <p className="mb-3 text-sm text-qn-muted">{t('系统或浏览器可能将音频发送给在线识别服务。识别结果经你确认后加入草稿。')}</p>
      <div role="status" className="whitespace-pre-wrap break-words">
        {state.listening && <p className="text-qn-accent">{t('正在聆听…')}</p>}
        {state.text}
        {state.error && <p className="text-qn-danger">{state.error}</p>}
      </div>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button onClick={voice.close}>{t('取消')}</Button>
        {state.listening
          ? <Button variant="primary" onClick={voice.stop}>{t('结束录音')}</Button>
          : <Button variant={state.text ? 'ghost' : 'primary'} onClick={voice.start}>{state.text ? t('重新录音') : t('开始录音')}</Button>}
        {!state.listening && state.text && <Button variant="primary" onClick={() => {
          onInsert(state.text)
          voice.close()
        }}>{t('加入草稿')}</Button>}
      </div>
    </Dialog>}
  </>
}
