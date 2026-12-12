// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { appendDictation, listen, readAloud } from '@qn/codex-client/browser/voice'
import { DictationButton } from './DictationButton'
import { MessageActions } from './MessageActions'
import { TooltipProvider } from './primitives'

class Recognition {
  lang = ''
  interimResults = false
  onresult!: (event: { results: ArrayLike<{ 0: { transcript: string }; isFinal: boolean }> }) => void
  onerror!: (event: { error: string }) => void
  onend!: () => void
  start = vi.fn()
  abort = vi.fn()
  stop = vi.fn(() => this.onend())
  result(text: string, final = true) {
    this.onresult({ results: [{ 0: { transcript: text }, isFinal: final }] })
  }
}

afterEach(() => vi.unstubAllGlobals())

it('仅在安全且支持的环境显示录音入口，主动开始并确认后才加入草稿', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const engine = new Recognition()
  vi.stubGlobal('webkitSpeechRecognition', class { constructor() { return engine } })
  const insert = vi.fn()
  const render = (key: string) => act(() => root.render(<TooltipProvider><DictationButton key={key} onInsert={insert} /></TooltipProvider>))
  const click = (text: string) => act(() => Array.from(document.querySelectorAll('button')).find((button) =>
    button.textContent === text || button.ariaLabel === text)!.click())
  try {
    vi.stubGlobal('isSecureContext', false)
    await render('a')
    expect(host.querySelector('button')).toBeNull()
    vi.stubGlobal('isSecureContext', true)
    await render('a')
    await click('语音输入')
    expect(document.body.textContent).toContain('在线识别服务')
    expect(engine.start).not.toHaveBeenCalled()
    await click('开始录音')
    expect(engine.start).toHaveBeenCalledOnce()
    await act(() => engine.result('临时预览', false))
    expect(document.body.textContent).toContain('临时预览')
    expect(Array.from(document.querySelectorAll('button'), (button) => button.textContent)).not.toContain('加入草稿')
    await act(() => engine.result('新正文'))
    await click('结束录音')
    expect(insert).not.toHaveBeenCalled()
    await click('加入草稿')
    expect(insert).toHaveBeenCalledWith('新正文')
    expect(appendDictation('@a.ts', '新正文')).toBe('@a.ts\n新正文')
    expect(appendDictation('前文\n', '新正文')).toBe('前文\n新正文')
    await click('语音输入')
    await click('开始录音')
    await render('b')
    expect(engine.abort).toHaveBeenCalledOnce()
    await act(() => { engine.result('迟到结果'); engine.onend() })
    expect(insert).toHaveBeenCalledOnce()
    expect(document.body.textContent).not.toContain('迟到结果')
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

it('拒绝麦克风、启动失败和只有临时结果时不会直接生成可用草稿', () => {
  const update = vi.fn()
  const engine = new Recognition()
  const Engine = class extends Recognition { constructor() { super(); return engine } }
  listen(Engine, update)
  engine.onerror({ error: 'not-allowed' })
  engine.onend()
  expect(update).toHaveBeenLastCalledWith({ listening: false, error: expect.stringContaining('麦克风'), text: '' })
  listen(Engine, update)
  engine.result('临时', false)
  engine.onend()
  expect(update).toHaveBeenLastCalledWith({ listening: false, error: expect.stringContaining('未识别'), text: '' })
  engine.start.mockImplementation(() => { throw Error() })
  listen(Engine, update)
  expect(update).toHaveBeenLastCalledWith({ listening: false, error: expect.stringContaining('不可用'), text: '' })
})

function mockSpeech() {
  vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} })
  const local = { lang: 'zh-CN', localService: true }
  const speech = {
    getVoices: () => [{ lang: 'en-US', localService: false }, local],
    speak: vi.fn<(utterance: SpeechSynthesisUtterance) => void>(), cancel: vi.fn(),
  }
  vi.stubGlobal('speechSynthesis', speech)
  return { speech, local }
}

it('朗读回复使用本地语音，停止后旧回调不再续读', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { speech, local } = mockSpeech()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><MessageActions markdown="**原文**。后半段。" /></TooltipProvider>))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="朗读回复"]')!.click())
    const first = speech.speak.mock.calls[0]![0]
    expect(first).toMatchObject({ text: '原文。', voice: local })
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="停止朗读"]')!.click())
    expect(speech.cancel).toHaveBeenCalledOnce()
    first.onend?.call(first, {} as SpeechSynthesisEvent)
    expect(speech.speak).toHaveBeenCalledOnce()
    const ended = vi.fn()
    readAloud('private', ended)
    expect(ended).toHaveBeenCalledWith(expect.stringContaining('本地朗读语音'))
    expect(speech.speak).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})
