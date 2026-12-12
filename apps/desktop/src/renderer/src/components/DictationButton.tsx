import { Mic } from 'lucide-react'
import { t } from '@qn/codex-client'
import { useDictation } from '../features/composer/useVoice'
import { IconButton, Modal } from './ui'

export function DictationButton({ onInsert }: { onInsert: (text: string) => void }) {
  const voice = useDictation()
  if (!voice) return null
  const { state } = voice
  return <>
    <IconButton label={t('语音输入')} aria-haspopup="dialog" onClick={voice.open}>
      <Mic size={17} aria-hidden />
    </IconButton>
    {state && <Modal title={t('语音输入')} onClose={voice.close} width="max-w-sm"
      description={t('系统或浏览器可能将音频发送给在线识别服务。识别结果经你确认后加入草稿。')}>
      <div role="status" className="whitespace-pre-wrap break-words">
        {state.listening && <p className="text-qn-accent">{t('正在聆听…')}</p>}
        {state.text}
        {state.error && <p className="text-qn-danger">{state.error}</p>}
      </div>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button type="button" className="qn-button-subtle" onClick={voice.close}>{t('取消')}</button>
        {state.listening
          ? <button type="button" className="qn-button" onClick={voice.stop}>{t('结束录音')}</button>
          : <button type="button" className={state.text ? 'qn-button-subtle' : 'qn-button'} onClick={voice.start}>
            {state.text ? t('重新录音') : t('开始录音')}
          </button>}
        {!state.listening && state.text && <button type="button" className="qn-button" onClick={() => {
          onInsert(state.text)
          voice.close()
        }}>{t('加入草稿')}</button>}
      </div>
    </Modal>}
  </>
}
