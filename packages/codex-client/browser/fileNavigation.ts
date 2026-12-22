/** 文件拖到输入框以外时，浏览器会打开文件并离开当前页面。已由组件处理的拖放不受影响。 */
export function preventFileNavigation(target: Window): void {
  for (const type of ['dragover', 'drop'] as const) {
    target.addEventListener(type, (event) => {
      if (event.defaultPrevented || !event.dataTransfer?.types.includes('Files')) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'none'
    })
  }
}
