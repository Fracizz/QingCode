import { WORKBENCH_PATH } from '../../shared/workbench'

async function start(): Promise<void> {
  // 浏览器里没有 preload，先接好与电脑的通道再加载界面，界面模块求值时就能判断运行环境。
  if (!window.qn && window.location.pathname.startsWith(WORKBENCH_PATH)) {
    const { installWebBridge } = await import('./web/webBridge')
    const connect = await installWebBridge()
    if (!connect) return
    await import('./renderApp')
    connect()
    return
  }
  await import('./renderApp')
}

void start()
