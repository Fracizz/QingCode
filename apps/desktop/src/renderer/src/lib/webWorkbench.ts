/** 桌面界面是否运行在浏览器里。桥接在界面加载前注入，可在模块顶层使用。 */
export const isWebWorkbench = (): boolean => typeof window !== 'undefined' && window.qn?.web !== undefined

/** 仅桌面客户端按原生窗口的前后台状态同步已读。 */
export const isDesktopWorkbench = (): boolean => typeof window !== 'undefined' && !!window.qn && !isWebWorkbench()

/** 浏览器里「本机」是运行 QingCode 的那台电脑，不是眼前这台，改用电脑名称避免误解。 */
export function hostComputerName(fallback: string): string {
  return (typeof window !== 'undefined' && window.qn?.web?.desktopName) || fallback
}

/** 目标文件是否就在用户眼前的电脑上，决定用默认程序打开还是下载。 */
export const isOnThisComputer = (targetId: string): boolean => targetId === 'local' && !isWebWorkbench()
