import { previewAddress, conversationServiceUrls, localServices, t, type ItemView } from '@qn/codex-client'
import type { MobilePreviewRequest, PreviewInput } from '@qn/protocol'
import { ArrowLeft, CornerDownLeft, Delete, Globe, RotateCw } from 'lucide-react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { callDevice, deviceConnectionParams, getGateway } from '../client'
import { getWindowNativePort } from '../native'
import { PreviewContext } from '../previewContext'
import { projectConnection } from '../projectApi'
import { useApp } from '../store'
import type { Project } from '../types'
import { Button, Dialog, Loading, Note, SheetAction } from './ui'

const DetectedService = createContext(false)

type Route = Pick<Project, 'targetId' | 'id'>

export function PreviewScope({ project, urls, items, children }: {
  project?: Route; urls?: string[]; items?: readonly ItemView[]; children: ReactNode
}) {
  const desktop = useApp((s) => s.activeId)
  const enabled = useApp((s) => s.agentSettings?.webPreview)
  const services = useMemo(() => !enabled ? [] : localServices((items ? conversationServiceUrls(items) : urls ?? [])
    .filter((url) => previewAddress(url))), [enabled, items, urls])
  const scope = JSON.stringify([desktop, project?.targetId, project?.id])
  const [page, setPage] = useState<{ scope: string; address?: string }>()
  const open = useCallback((address?: string) => setPage({ scope, address }), [scope])
  const close = useCallback(() => setPage(undefined), [])
  const available = enabled && project && desktop
  useEffect(() => { setPage(undefined) }, [scope, enabled])
  return <PreviewContext.Provider value={available ? open : null}>
    <DetectedService.Provider value={services.length > 0}>{children}</DetectedService.Provider>
    {available && page?.scope === scope && (page.address
      ? <PreviewPage project={project} desktop={desktop} address={page.address} close={close} />
      : <PortPicker services={services} open={open} close={close} />)}
  </PreviewContext.Provider>
}

export function PreviewButton({ autoHide }: { autoHide?: boolean }) {
  const open = useContext(PreviewContext)
  const detected = useContext(DetectedService)
  if (!open || (autoHide && !detected)) return null
  return <Button variant="ghost" className="qn-header-icon size-[44px] shrink-0" aria-label={t('预览开发服务')}
    aria-haspopup="dialog" onClick={() => open()}>
    <Globe className={detected ? 'text-qn-accent' : undefined} size={20} aria-hidden />
  </Button>
}

function PortPicker({ services, open, close }: {
  services: ReturnType<typeof localServices>; open(address: string): void; close(): void
}) {
  const [port, setPort] = useState('')
  const address = previewAddress(port)
  return <Dialog title={t('预览开发服务')} onClose={close}>
    <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); if (address) open(address.href) }}>
      <input className="qn-input min-w-0 flex-1" inputMode="numeric" value={port} placeholder={t('开发端口，如 5173')}
        aria-label={t('端口')} onChange={(event) => setPort(event.target.value)} />
      <Button type="submit" variant="primary" disabled={!address}>{t('打开预览')}</Button>
    </form>
    <div className="qn-sheet-actions mt-2">{services.map(({ label, url }) =>
      <SheetAction key={url} icon={Globe} onClick={() => open(url)}>{label}</SheetAction>)}</div>
  </Dialog>
}

function PreviewPage({ project, desktop, address, close }: {
  project: Route; desktop: string; address: string; close(): void
}) {
  const { id: projectId, targetId } = project
  const [image, setImage] = useState('')
  const [error, setError] = useState('')
  const queue = useRef<PreviewInput[]>([])
  const url = previewAddress(address)
  const terminal = useApp((s) => s.agentSettings?.terminalEnabled)
  useEffect(() => {
    const connection = projectConnection(desktop)
    const origin = previewAddress(address)
    if (!connection || !origin) { close(); return }
    if (!terminal) {
      setError(t('请在电脑的手机连接设置中启用手机终端'))
      return
    }
    const native = getWindowNativePort()
    if (native && origin.protocol !== 'http:') {
      setError(t('Android 预览请使用 HTTP 开发端口'))
      return
    }
    const gateway = getGateway()
    const rpc = <T,>(params: MobilePreviewRequest) => gateway.rpc<T>(connection, 'mobile.preview', params)
    let stopped = false
    let session: string | undefined
    let timer: ReturnType<typeof setTimeout>
    const release = () => {
      clearTimeout(timer)
      const id = session
      session = undefined
      if (!id) return
      if (native) void callDevice('preview.close', { id }).catch(() => {})
      void rpc({ action: 'close', id }).catch(() => {})
    }
    const failed = () => {
      if (stopped) return
      release()
      setError(t('无法预览，请检查开发端口、目标连接和版本。'))
    }
    const run = async () => {
      queue.current = []
      setImage('')
      setError('')
      const { id } = await rpc<{ id: string }>({ action: 'open', targetId, projectId, address: origin.href })
      session = id
      if (stopped) return release()
      if (native) {
        const { host, port, fp } = await deviceConnectionParams(connection)
        if (stopped) return
        const keep = () => {
          void rpc({ action: 'keep', id }).then(() => {
            if (session) timer = setTimeout(keep, 25000)
          }, failed)
        }
        timer = setTimeout(keep, 25000)
        await callDevice('preview.show', { host, port, fp, id, address: origin.href, targetId }, 0)
        if (!stopped && session) close()
        return
      }
      const frame = async () => {
        const { image } = await rpc<{ image: string }>({ action: 'frame', id, input: queue.current.shift() })
        if (stopped) return
        if (image) setImage(image)
        timer = setTimeout(() => { void frame().catch(failed) }, queue.current.length ? 0 : document.hidden ? 5000 : 250)
      }
      await frame()
    }
    void run().catch(failed)
    return () => { stopped = true; release() }
  }, [address, close, desktop, projectId, targetId, terminal])

  return <Dialog title={url?.host ?? t('预览开发服务')} placement="full" onClose={close}>
    {error ? <Note tone="error" message={error} /> : !image ? <Loading /> :
      <PreviewScreen image={image} send={(event) => { if (queue.current.length < 32) queue.current.push(event) }} />}
  </Dialog>
}

function PreviewScreen({ image, send }: { image: string; send(input: PreviewInput): void }) {
  const [input, setInput] = useState('')
  const start = useRef<number | null>(null)
  return <>
    <div className="flex flex-1 min-h-0 justify-center">
      <img src={'data:image/jpeg;base64,' + image} alt={t('预览开发服务')} draggable={false}
        className="touch-none self-center max-h-full max-w-full select-none"
        onPointerDown={(e) => { start.current = e.clientY; e.currentTarget.setPointerCapture(e.pointerId) }}
        onPointerCancel={() => { start.current = null }}
        onWheel={(e) => send({ kind: 'scroll', dy: Math.max(-3000, Math.min(3000, -e.deltaY)) })}
        onPointerUp={(e) => {
          if (start.current === null) return
          const dy = e.clientY - start.current
          start.current = null
          const box = e.currentTarget.getBoundingClientRect()
          if (Math.abs(dy) > 6) send({ kind: 'scroll', dy: Math.max(-3000, Math.min(3000, dy * 780 / box.height)) })
          else send({ kind: 'tap', x: Math.max(0, Math.min(1, (e.clientX - box.x) / box.width)), y: Math.max(0, Math.min(1, (e.clientY - box.y) / box.height)) })
        }} />
    </div>
    <form className="mt-2 flex gap-1" onSubmit={(event) => {
      event.preventDefault()
      if (input) send({ kind: 'insert', text: input })
      else send({ kind: 'enter' })
      setInput('')
    }}>
      <Button type="button" variant="ghost" aria-label={t('网页后退')} onClick={() => send({ kind: 'back' })}><ArrowLeft size={18} /></Button>
      <Button type="button" variant="ghost" aria-label={t('刷新')} onClick={() => send({ kind: 'reload' })}><RotateCw size={18} /></Button>
      <input className="qn-input min-w-0 flex-1" autoComplete="off" value={input} maxLength={4096}
        placeholder={t('输入到网页')} aria-label={t('输入到网页')} onChange={(e) => setInput(e.target.value)} />
      <Button type="button" variant="ghost" aria-label={t('网页退格')} onClick={() => send({ kind: 'backspace' })}><Delete size={18} /></Button>
      <Button type="submit" aria-label={t('输入到网页')}><CornerDownLeft size={18} /></Button>
    </form>
  </>
}
