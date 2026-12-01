# 插件下载清单 / Plugin downloads

## ripgrep (`rg`)

如果 QingCode Release 提供 `.qnplugin` 附件，下载与目标机系统和架构匹配的包及其 `.sha256` 文件。也可以用下表的官方 ripgrep 发布包制作 `.qnplugin`。平台按运行 QingCode Server 的目标机选择。

Use the `.qnplugin` and `.sha256` files from the QingCode Release when available. To build your own `.qnplugin`, download the official ripgrep archive for the machine running QingCode Server.

| 目标平台 / Target | 插件平台值 / Platform | 官方发布包 / Archive | SHA-256 |
| --- | --- | --- | --- |
| Windows x64 | `win32-x64` | [ZIP][win-x64] | [校验 / Checksum][win-x64-sha] |
| Windows ARM64 | `win32-arm64` | [ZIP][win-arm64] | [校验 / Checksum][win-arm64-sha] |
| Linux x64 | `linux-x64` | [tar.gz][linux-x64] | [校验 / Checksum][linux-x64-sha] |
| Linux ARM64 | `linux-arm64` | [tar.gz][linux-arm64] | [校验 / Checksum][linux-arm64-sha] |
| macOS Intel | `darwin-x64` | [tar.gz][mac-x64] | [校验 / Checksum][mac-x64-sha] |
| macOS Apple Silicon | `darwin-arm64` | [tar.gz][mac-arm64] | [校验 / Checksum][mac-arm64-sha] |

清单使用 [ripgrep 16.0.0 的官方发布文件](https://github.com/BurntSushi/ripgrep/releases/tag/16.0.0)，Linux 选用 musl 包。

1. 按 `.sha256` 验证下载文件。使用官方归档制作插件时，解压后用 `rg` 或 `rg.exe` 和随包许可证生成插件。见[离线插件打包命令](tasks/T42-offline-tool-plugins.md#制作发布附件)。
2. 在桌面端打开 **设置 → 插件 → 离线工具**，导入 `.qnplugin` 后选择目标机安装。纯直连目标可由管理员将 `rg` 安装到目标机的 `PATH`。

Verify the downloaded file against its checksum. For an upstream archive, extract `rg` or `rg.exe` and the bundled licenses, then run the [plugin packaging command](tasks/T42-offline-tool-plugins.md#制作发布附件). In the desktop app, open **Settings → Plugins → Offline tools**, import the `.qnplugin`, and install it on the selected target. For direct-only connections, the host administrator can install `rg` on the target’s `PATH`.

[win-x64]: https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-pc-windows-msvc.zip
[win-x64-sha]: https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-pc-windows-msvc.zip.sha256
[win-arm64]: https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-aarch64-pc-windows-msvc.zip
[win-arm64-sha]: https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-aarch64-pc-windows-msvc.zip.sha256
[linux-x64]: https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz
[linux-x64-sha]: https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz.sha256
[linux-arm64]: https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-aarch64-unknown-linux-musl.tar.gz
[linux-arm64-sha]: https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-aarch64-unknown-linux-musl.tar.gz.sha256
[mac-x64]: https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-apple-darwin.tar.gz
[mac-x64-sha]: https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-apple-darwin.tar.gz.sha256
[mac-arm64]: https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-aarch64-apple-darwin.tar.gz
[mac-arm64-sha]: https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-aarch64-apple-darwin.tar.gz.sha256
