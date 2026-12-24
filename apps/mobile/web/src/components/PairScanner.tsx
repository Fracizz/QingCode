import { parseAccountInvite, t } from '@qn/codex-client'
import { useEffect, useRef, useState } from 'react'
import { callDevice } from '../client'
import { parsePairingLink } from '../link'
import { friendlyError } from '../state'
import { toast } from '../toast'
import { Dialog, Loading } from './ui'

const SCAN_INTERVAL_MS = 120

const usableCode = (value: string) => parsePairingLink(value) !== null || parseAccountInvite(value) !== null

function PairScanner({ onResult }: { onResult: (link: string | null) => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const report = useRef(onResult)
  const [ready, setReady] = useState(false)
  const [wrongCode, setWrongCode] = useState(false)
  useEffect(() => { report.current = onResult }, [onResult])

  useEffect(() => {
    let stopped = false
    let stream: MediaStream | undefined
    let timer: number | undefined
    const stop = () => {
      stopped = true
      window.clearTimeout(timer)
      stream?.getTracks().forEach((track) => track.stop())
    }
    const finish = (link: string | null) => {
      if (stopped) return
      stop()
      report.current(link)
    }
    const fail = () => {
      if (stopped) return
      toast(t('扫码不可用，可用系统相机或粘贴连接信息。'), { tone: 'warn' })
      finish(null)
    }
    // 切到后台时系统会收回相机，回来后画面不再更新，直接结束本次扫码。
    const onHidden = () => { if (document.hidden) finish(null) }

    const start = async () => {
      const { createFrameScanner } = await import('../browserQr')
      if (stopped) return
      const opened = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      })
      stream = opened
      const node = video.current
      // 等待相机期间用户可能已关闭扫码页，迟到的画面流也要释放。
      if (stopped || !node) {
        opened.getTracks().forEach((track) => track.stop())
        return
      }
      opened.getVideoTracks()[0]?.addEventListener('ended', fail)
      node.srcObject = opened
      await node.play()
      if (stopped) return
      setReady(true)
      const scanFrame = createFrameScanner(usableCode)
      const tick = () => {
        if (stopped) return
        const value = scanFrame(node)
        if (value !== null && usableCode(value)) {
          finish(value)
          return
        }
        if (value !== null) setWrongCode(true)
        timer = window.setTimeout(tick, SCAN_INTERVAL_MS)
      }
      tick()
    }
    document.addEventListener('visibilitychange', onHidden)
    void start().catch(fail)
    return () => {
      document.removeEventListener('visibilitychange', onHidden)
      stop()
    }
  }, [])

  return (
    <Dialog title={t('扫描配对二维码')} placement="full" onClose={() => onResult(null)}>
      <div className="qn-pair-camera">
        <video ref={video} muted playsInline aria-label={t('相机画面')} />
        {ready ? <div className="qn-pair-camera-frame" aria-hidden /> : <div className="m-auto"><Loading text={t('正在打开相机…')} /></div>}
      </div>
      <p className={`mt-3 text-center text-sm ${wrongCode ? 'text-qn-warn' : 'text-qn-muted'}`} role="status">
        {wrongCode ? t('二维码里没有可用的 QingCode Next 配对链接。') : t('将电脑上的配对二维码放入框内')}
      </p>
    </Dialog>
  )
}

/** 申请相机权限后在应用内扫配对码；取消或相机不可用时返回 null，不可用时已提示原因。`scanner` 须渲染在页面里。 */
export function usePairScan() {
  const [scanning, setScanning] = useState(false)
  const [pending, setPending] = useState<{ resolve: (link: string | null) => void } | null>(null)
  const scan = async (): Promise<string | null> => {
    setScanning(true)
    try {
      await callDevice('camera.request', {}, 300_000)
      return await new Promise<string | null>((resolve) => setPending({ resolve }))
    } catch (err) {
      toast(friendlyError(err, t('扫码不可用，可用系统相机或粘贴连接信息。')), { tone: 'warn' })
      return null
    } finally {
      setPending(null)
      setScanning(false)
    }
  }
  return { scanning, scan, scanner: pending && <PairScanner onResult={pending.resolve} /> }
}
