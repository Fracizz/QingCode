/** 本机文件交给系统处理：open 用默认程序打开，reveal 在文件管理器中选中。 */
export type LocalFileOpenMode = 'open' | 'reveal'

/** opened：已交给默认程序；revealed：可执行文件改为在文件管理器中显示；failed：路径无效或系统打开失败。 */
export type LocalFileOpenResult = 'opened' | 'revealed' | 'failed'

/**
 * 系统「打开」会直接运行的文件类型。终端输出可能来自任意程序，链接点到这些文件时只在文件管理器中显示，
 * 由用户自己决定是否运行。POSIX 上带执行位的文件由主进程另行判断。
 */
const EXECUTABLE_EXTENSIONS = new Set([
  // Windows
  'exe', 'com', 'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'msi', 'msp', 'mst',
  'scr', 'pif', 'lnk', 'url', 'hta', 'cpl', 'msc', 'jar', 'reg', 'inf', 'scf', 'appref-ms', 'application', 'gadget',
  'settingcontent-ms', 'library-ms', 'search-ms', 'diagcab', 'appx', 'msix', 'appinstaller',
  // macOS
  'app', 'command', 'tool', 'pkg', 'mpkg', 'terminal', 'workflow', 'scpt', 'applescript', 'fileloc', 'webloc',
  // Linux
  'sh', 'bash', 'zsh', 'csh', 'ksh', 'fish', 'run', 'bin', 'desktop', 'appimage', 'deb', 'rpm', 'py', 'pl', 'rb',
])

export function isExecutableLocalPath(path: string): boolean {
  // Windows 会忽略文件名末尾的点和空格，`a.exe.` 仍按 exe 运行。
  const name = (path.split(/[\\/]/).pop() ?? '').replace(/[. ]+$/, '')
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return false
  return EXECUTABLE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase())
}
