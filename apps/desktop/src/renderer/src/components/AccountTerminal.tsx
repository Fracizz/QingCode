import '@xterm/xterm/css/xterm.css'
import { Terminal } from '@xterm/xterm'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { FitAddon } from '@xterm/addon-fit'
import { useEffect, useRef, useState } from 'react'
import { t, type AgentKind } from '@qn/codex-client'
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
  const [message, setMessage] = useState('')
  const opened = useRef(false)
  const [command, setCommand] = useState('')
  const input = useRef<(data: string) => void>(undefined)
  useEffect(() => {
    const modal = dialog.current!
    const host = container.current!
    modal.showModal()
    const style = getComputedStyle(host)
    const terminal = new Terminal({
      fontSize: 14, scrollback: 500, allowProposedApi: false,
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
      if (!disposed) setMessage(t('无法使用此终端，请在目标机的官方程序中操作。'))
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
        setMessage(t('终端已退出'))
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

  return (
    <dialog ref={dialog} aria-label={title} className="m-auto w-[min(94vw,900px)] rounded-xl bg-qn-bg p-3 shadow-[var(--qn-shadow-dialog)] forced-colors:border text-sm text-qn-text backdrop:bg-qn-bg/70"
      onCancel={(event) => { event.preventDefault(); done(opened.current) }}>
      <div className="flex items-center justify-between gap-3">
        <strong className="min-w-0 truncate">{title}</strong>
        <button className="qn-button-subtle shrink-0" onClick={() => done(opened.current)}>{t('关闭并刷新')}</button>
      </div>
      <p role="status" className="my-2 select-text break-all text-qn-muted">{message || (command
        ? t('请在下方手动输入 {command}，按官方提示完成操作。', { command }) : t('正在打开终端…'))}</p>
      {message && !opened.current && <code className="select-text">
        {(agent === 'codex' ? 'codex ' : agent + ' → /') + (logout ? 'logout' : 'login')}
      </code>}
      <div ref={container} className="h-[min(55dvh,480px)] bg-qn-bg text-qn-text" />
      <div className="mt-2 flex flex-wrap gap-2">
        {(['Esc', 'ArrowUp', 'ArrowDown', 'Enter', 'Ctrl+C'] as const).map((key, index) =>
          <button key={key} type="button" className="qn-button-subtle min-w-11"
            disabled={!command || !!message} onClick={() => input.current?.(['\x1b', '\x1b[A', '\x1b[B', '\r', '\x03'][index]!)}>
            {key === 'ArrowUp' ? <ArrowUp size={16} aria-label={key} /> : key === 'ArrowDown' ? <ArrowDown size={16} aria-label={key} /> : key}
          </button>)}
      </div>
    </dialog>
  )
}
