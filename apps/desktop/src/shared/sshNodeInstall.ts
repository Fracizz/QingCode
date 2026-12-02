const linuxCommand = `bash -o pipefail -c '
  export NVM_DIR="\${NVM_DIR:-$HOME/.nvm}"
  if [ ! -s "$NVM_DIR/nvm.sh" ]; then
    mkdir -p "$NVM_DIR" || exit 1
    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.8/install.sh | bash || exit 1
  fi
  . "$NVM_DIR/nvm.sh" && nvm install --lts && node -v
'`
const windowsCommand = 'winget install --id OpenJS.NodeJS.LTS --exact --source winget --scope machine'
const downloadUrl = 'https://nodejs.org/en/download'

export function sshNodeInstallHint(os: string, reason: string): Error {
  if (os === 'Windows') {
    return new Error(`${reason}\n在远端 PowerShell 运行以下命令。安装后可重新登录 SSH，执行 node -v 确认版本，再重试连接。\n${windowsCommand}\n没有 WinGet 时，从 Node.js 官网下载安装程序。${downloadUrl}`)
  }
  if (os === 'Linux' || os === 'Darwin') {
    return new Error(`${reason}\n用当前 SSH 账号在远端执行以下命令。确认版本后，重试连接。\n${linuxCommand}`)
  }
  return new Error(`${reason}\n从 Node.js 官网选择适用远端系统的安装方式，安装后执行 node -v，再重试连接。${downloadUrl}`)
}

/** 只复制 QingCode 提供的固定安装命令。 */
export function sshNodeInstallCommand(message: string | null | undefined): string | undefined {
  return [windowsCommand, linuxCommand].find((command) => message?.includes(`\n${command}`))
}
