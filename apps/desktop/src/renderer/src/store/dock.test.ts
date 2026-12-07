import { afterEach, describe, expect, it, vi } from 'vitest'
import * as layout from '../lib/viewTransition'
import { DEFAULT_DOCK, DEFAULT_PINNED, FILES_MIN, TOOL_MIN, parseDockPrefs, toolPanelLayout, useDock } from './dock'

afterEach(() => {
  vi.restoreAllMocks()
  useDock.setState(useDock.getInitialState())
})

describe('停靠栏偏好解析', () => {
  it('缺失或损坏时回落默认', () => {
    expect(parseDockPrefs(null)).toEqual(DEFAULT_DOCK)
    expect(parseDockPrefs('{bad')).toEqual(DEFAULT_DOCK)
  })

  it('宽度夹紧到范围内，未知工具视为收起', () => {
    expect(parseDockPrefs(JSON.stringify({ tool: 'git', filesWidth: 10, toolWidth: 10 }))).toEqual({
      tool: 'git',
      filesWidth: FILES_MIN,
      toolWidth: TOOL_MIN,
      previewWidth: null,
      pinned: DEFAULT_PINNED,
    })
    expect(parseDockPrefs(JSON.stringify({ tool: 'terminal' })).tool).toBeNull()
  })

  it('固定面板过滤旧版侧边对话和未知项，并按清单顺序保存', () => {
    expect(parseDockPrefs(null).pinned).toEqual(['preview', 'explorer', 'git'])
    expect(parseDockPrefs(JSON.stringify({ pinned: ['sideChat', 'terminal', 'run', 'git'] })).pinned).toEqual(['git', 'run'])
    expect(parseDockPrefs(JSON.stringify({ pinned: [] })).pinned).toEqual([])
    const original = useDock.getState().pinned
    try {
      useDock.setState({ pinned: ['git'] })
      useDock.getState().togglePinned('explorer')
      expect(useDock.getState().pinned).toEqual(['explorer', 'git'])
      useDock.getState().togglePinned('git')
      expect(parseDockPrefs(JSON.stringify(useDock.getState())).pinned).toEqual(['explorer'])
    } finally {
      useDock.getState().togglePinned('explorer')
      useDock.setState({ pinned: original })
    }
  })

  it('保存和读取超过旧上限的工具宽度，显示时随可用宽度调整', () => {
    useDock.getState().setToolWidth(1000)
    useDock.getState().setFilesWidth(1800)
    const prefs = parseDockPrefs(JSON.stringify(useDock.getState()))
    expect(prefs).toMatchObject({ toolWidth: 1000, filesWidth: 1800 })
    expect(toolPanelLayout(prefs.toolWidth, 1201)).toEqual({ min: 200, max: 900, width: 900 })
    expect(toolPanelLayout(prefs.toolWidth, 1500)).toEqual({ min: 200, max: 1125, width: 1000 })
  })

  it('浏览器面板宽度独立保存，复位时使用默认宽度', () => {
    const { setPreviewWidth } = useDock.getState()
    setPreviewWidth(900)
    const saved = parseDockPrefs(JSON.stringify(useDock.getState()))
    expect(saved).toMatchObject({ previewWidth: 900, toolWidth: DEFAULT_DOCK.toolWidth })
    setPreviewWidth(null)
    expect(parseDockPrefs(JSON.stringify(useDock.getState())).previewWidth).toBeNull()
  })
})

it('文件视图的目录和内容搜索独立于聊天停靠栏', () => {
  const dock = useDock.getState()
  dock.showTool('git')
  dock.setView('files')
  dock.toggleTool('search')
  expect(useDock.getState()).toMatchObject({ view: 'files', fileTool: 'search', tool: 'git' })
  dock.toggleTool('explorer')
  dock.setView('chat')
  expect(useDock.getState()).toMatchObject({ view: 'chat', fileTool: 'explorer', tool: 'git' })
})

it('再次点击当前视图会收起，点击任一视图会展开或切换', () => {
  const { toggleView } = useDock.getState()
  expect(useDock.getState().view).toBe('chat')
  toggleView('chat')
  expect(useDock.getState().view).toBeNull()
  toggleView('files')
  expect(useDock.getState().view).toBe('files')
  toggleView('files')
  expect(useDock.getState().view).toBeNull()
  toggleView('files')
  toggleView('chat')
  expect(useDock.getState().view).toBe('chat')
})

it('视图收起时，打开停靠工具会展开对话并显示该工具', () => {
  const { showTool, toggleView, toggleTool } = useDock.getState()
  showTool('search')
  toggleView('chat')
  toggleTool('search')
  expect(useDock.getState()).toMatchObject({ view: 'chat', tool: 'search' })
  toggleTool('search')
  expect(useDock.getState()).toMatchObject({ view: 'chat', tool: null })
})

it('截图等待期间的旧操作不会覆盖最新选择', () => {
  const updates: Array<() => void> = []
  const transition = vi.spyOn(layout, 'transitionLayout').mockImplementation((_, update) => {
    updates.push(update)
  })
  const { toggleTool } = useDock.getState()
  toggleTool('schedule')
  toggleTool('schedule')
  updates.shift()?.()
  expect(useDock.getState().tool).toBeNull()

  toggleTool('schedule')
  updates.shift()?.()
  expect(useDock.getState().tool).toBe('schedule')
  toggleTool('schedule')
  toggleTool('search')
  expect(useDock.getState().tool).toBe('search')
  updates.shift()?.()
  expect(useDock.getState().tool).toBe('search')
  expect(transition).toHaveBeenCalledTimes(3)
})

it('从定时任务管理页切换停靠栏工具时回到对话视图', () => {
  vi.spyOn(layout, 'transitionLayout').mockImplementation((_, update) => update())
  const dock = useDock.getState()
  dock.setView('schedules')
  dock.toggleTool('schedule')
  expect(useDock.getState()).toMatchObject({ view: 'chat', tool: 'schedule' })
})

it('选择页选中工具时原位替换，离开对话视图或收起时关闭', () => {
  const transition = vi.spyOn(layout, 'transitionLayout').mockImplementation((_, update) => update())
  const dock = useDock.getState()
  dock.showPicker()
  expect(useDock.getState()).toMatchObject({ picker: true, tool: null })

  // 选择页与工具同宽，不走转场。
  dock.showTool('git')
  expect(useDock.getState()).toMatchObject({ picker: false, tool: 'git' })
  expect(transition).not.toHaveBeenCalled()

  dock.hideTool()
  dock.showPicker()
  dock.hideTool()
  expect(useDock.getState()).toMatchObject({ picker: false, tool: null })

  dock.showPicker()
  dock.setView('chat')
  expect(useDock.getState().picker).toBe(true)
  dock.setView('preview')
  expect(useDock.getState().picker).toBe(false)
})
