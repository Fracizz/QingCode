import '@xterm/xterm/css/xterm.css'
import { Terminal } from '@xterm/xterm'
import { ArrowDown, ArrowUp, CircleAlert, LoaderCircle } from 'lucide-react'
import { FitAddon } from '@xterm/addon-fit'
import { useEffect, useRef, useState } from 'react'
import { t, type AgentKind } from '@qn/codex-client'
import { useWindowScrim } from '../lib/theme'
import type { TermAttachResult, TermOpenResult, TermOutputChunk } from '@qn/protocol'

export interface AccountConsole {
  opened: TermOpenResult
  listen: (receive: (name: string, payload: unknown) => void) => () => void
  attach: (sinceSeq: number) => Promise<TermAttachResult>
  write: (data: string) => Promise<unknown>
  resize: (cols: number, rows: number) => Promise<unknown>
  close: () => Promise<unknown>
}

export type OpenConsole = (cols: number, rows: number) => Promise<AccountConsole>

export default function AccountTerminal({ title, agent, logout, open, done }: {
  title: string; agent: AgentKind; logout: boolean; open: OpenConsole; done: (opened: boolean) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const container = useRef<HTMLDivElement>(null)
  const [phase, setPhase] = useState<'opening' | 'ready' | 'ended' | 'failed'>('opening')
  const opened = useRef(false)
  const [command, setCommand] = useState('')
  const input = useRef<(data: string) => void>(undefined)
  useWindowScrim(true, 0.6)
  useEffect(() => {
    const modal = dialog.current!
    const host = container.current!
    modal.showModal()
    const style = getComputedStyle(host)
    const terminal = new Terminal({
      fontSize: 14, fontFamily: style.fontFamily, scrollback: 500, allowProposedApi: false,
      theme: { background: style.backgroundColor, foreground: style.color, cursor: style.color },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host)
    fit.fit()
    let disposed = false
    let connection: AccountConsole | undefined
    let off: (() => void) | undefined
    const fail = () => {
      if (disposed) return
      input.current = undefined
      terminal.options.disableStdin = true
      // A late resize error must not replace the normal end of the program.
      setPhase((now) => now === 'ended' ? now : 'failed')
    }
    const observer = new ResizeObserver(() => fit.fit())
    observer.observe(host)
    terminal.onResize(({ cols, rows }) => {
      if (connection) void connection.resize(cols, rows).catch(fail)
    })
    async function start() {
      // Strict mode may unmount the first effect before the first paint.
      await Promise.resolve()
      if (disposed) return
      const session = await open(terminal.cols, terminal.rows)
      if (disposed) return void session.close().catch(() => {})
      connection = session
      const { termId, accountCommand } = session.opened
      if (!accountCommand) {
        connection = undefined
        await session.close()
        return fail()
      }
      opened.current = true
      let last = 0
      let ended = false
      let queue: TermOutputChunk[] | null = []
      const render = (chunk: TermOutputChunk) => {
        if (disposed || chunk.seq <= last) return
        last = chunk.seq
        terminal.write(Uint8Array.from(atob(chunk.data), (char) => char.charCodeAt(0)))
      }
      function end() {
        ended = true
        input.current = undefined
        terminal.options.disableStdin = true
        setPhase('ended')
      }
      async function replay() {
        const result = await session.attach(last)
        if (disposed) return
        for (const chunk of result.chunks) render(chunk)
        for (const chunk of queue ?? []) render(chunk)
        queue = null
        if (!result.alive) end()
      }
      off = session.listen((name, raw) => {
        const chunk = raw as TermOutputChunk & { termId: string }
        if (disposed || chunk?.termId !== termId) return
        if (name === 'term.exit') end()
        if (name === 'term.data') {
          if (queue) queue.push(chunk)
          else if (chunk.seq > last + 1) {
            queue = [chunk]
            void replay().catch(fail)
          } else render(chunk)
        }
      })
      await replay()
      if (disposed || ended) return
      setCommand((accountCommand === '/' ? '/' : accountCommand + ' ') + (logout ? 'logout' : 'login'))
      setPhase((now) => now === 'opening' ? 'ready' : now)
      let writes = Promise.resolve()
      input.current = (text) => {
        const bytes = new TextEncoder().encode(text)
        for (let offset = 0; offset < bytes.length; offset += 8192) {
          const data = btoa(String.fromCharCode(...bytes.subarray(offset, offset + 8192)))
          writes = writes.then(async () => {
            if (!disposed && input.current) await session.write(data)
          }).catch(fail)
        }
      }
      terminal.onData((data) => input.current?.(data))
      terminal.focus()
    }
    void start().catch(fail)
    return () => {
      disposed = true
      input.current = undefined
      off?.()
      observer.disconnect()
      terminal.dispose()
      modal.close()
      void connection?.close().catch(() => {})
    }
  }, [open, logout])

  // The user always types the command; the dialog only shows it.
  const failed = phase === 'failed'
  const shown = failed ? (agent === 'codex' ? 'codex ' : agent + ' → /') + (logout ? 'logout' : 'login') : command
  const [before, after] = t('请在下方手动输入 {command}，按官方提示完成操作。', { command: '\n' }).split('\n')
  const chip = <code className="mx-1 select-text whitespace-nowrap rounded-md bg-qn-accent/12 px-1.5 py-0.5 font-mono font-medium text-qn-accent">{shown}</code>

  return (
    <dialog ref={dialog} aria-label={title} className="qn-account-terminal m-auto w-[min(94vw,820px)] rounded-xl bg-qn-panel p-4 shadow-[var(--qn-shadow-dialog)] forced-colors:border text-sm text-qn-text backdrop:bg-qn-image-scrim"
      onCancel={(event) => { event.preventDefault(); done(opened.current) }}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <strong className="block text-base font-semibold">{logout ? t('在官方程序中登出') : t('在官方程序中登录')}</strong>
          <span className="block truncate text-qn-muted">{title}</span>
        </div>
        <button type="button" className={`${phase === 'ended' ? 'qn-button qn-button-primary' : 'qn-button-subtle'} shrink-0`}
          onClick={() => done(opened.current)}>{t('关闭并刷新')}</button>
      </div>
      <p role="status" className={`mt-3 flex items-start gap-2 rounded-lg px-3 py-2 leading-6 ${failed ? 'bg-qn-danger/10' : 'bg-qn-text/5'}`}>
        {phase === 'opening' && <LoaderCircle size={14} aria-hidden className="mt-[5px] shrink-0 animate-spin text-qn-muted" />}
        {failed && <CircleAlert size={14} aria-hidden className="mt-[5px] shrink-0 text-qn-danger" />}
        <span className="min-w-0 wrap-anywhere">
          {phase === 'opening' ? t('正在打开终端…') : phase === 'ended' ? t('终端已退出')
            : failed ? <>{t('无法使用此终端，请在目标机的官方程序中操作。')}{!opened.current && chip}</>
              : <>{before}{chip}{after}</>}
        </span>
      </p>
      <div hidden={failed && !opened.current} className="mt-3 rounded-lg bg-qn-bg p-3">
        <div ref={container} className="h-[min(50dvh,440px)] bg-qn-bg font-mono text-qn-text" />
      </div>
      {(phase === 'opening' || phase === 'ready') && <div className="qn-account-keys mt-3 flex flex-wrap gap-2">
        {(['Esc', 'ArrowUp', 'ArrowDown', 'Enter', 'Ctrl+C'] as const).map((key, index) =>
          <button key={key} type="button" className="qn-button-subtle inline-flex min-w-11 items-center justify-center"
            // Keep the focus, and the phone keyboard, in the terminal.
            onMouseDown={(event) => event.preventDefault()}
            disabled={phase !== 'ready'} onClick={() => input.current?.(['\x1b', '\x1b[A', '\x1b[B', '\r', '\x03'][index]!)}>
            {key === 'ArrowUp' ? <ArrowUp size={16} aria-label={key} /> : key === 'ArrowDown' ? <ArrowDown size={16} aria-label={key} /> : key}
          </button>)}
      </div>}
    </dialog>
  )
}
