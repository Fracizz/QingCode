import path from 'node:path'

/**
 * 用户在设置里填写的程序路径：`~/…` 与相对路径都以用户主目录为准，换成绝对路径。
 * daemon 的工作目录通常就是主目录，检测和 app-server 能找到相对路径；但终端、pi RPC、Claude SDK
 * 在项目目录里启动，原样传过去会报找不到文件。裸名字仍交给 PATH 查找。
 */
export function expandAgentPath(file: string, home: string, platform: string = process.platform): string {
  const win = platform === 'win32'
  const p = win ? path.win32 : path.posix
  if (!(win ? /[\\/]/ : /\//).test(file) || p.isAbsolute(file)) return file
  // `C:foo` 是相对某个盘符当前目录的写法，拼到主目录下没有意义。
  if (win && /^[a-z]:/i.test(file)) return file
  return p.join(home, (win ? /^~[\\/]/ : /^~\//).test(file) ? file.slice(2) : file)
}
