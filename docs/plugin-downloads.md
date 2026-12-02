# 插件下载清单 / Plugin downloads

## 下载与安装 / Download and install

在 [QingCode Releases](https://github.com/Fracizz/QingCode/releases) 打开相应 `next-v…` 版本的 **Assets**。下载 `QingCode-Next-plugin-<工具>-<上游版本>-<平台>.qnplugin` 及同名 `.sha256` 文件。平台按运行 QingCode Server 的目标机选择。例如 Windows 电脑连接 Linux x64 目标时，选 `linux-x64`。没有对应附件时，可按下文自行制作。

Open **Assets** for your `next-v…` version on [QingCode Releases](https://github.com/Fracizz/QingCode/releases). Download the `.qnplugin` and its matching `.sha256` for the machine running QingCode Server. For a Windows desktop connected to a Linux x64 target, choose `linux-x64`. If an asset is unavailable, you can make it using the instructions below.

1. 在下载目录校验文件。Linux 可用 `sha256sum -c <文件>.qnplugin.sha256`，macOS 可用 `shasum -a 256 -c <文件>.qnplugin.sha256`。Windows 可在 PowerShell 中运行 `Get-FileHash <文件>.qnplugin -Algorithm SHA256`，将输出与 `.sha256` 的摘要对照。
2. 桌面端打开 **设置 → 插件 → 离线工具 → 导入离线包**，选择 `.qnplugin`，再选择已连接的本机或 SSH 目标安装。纯直连目标可由管理员将工具安装到目标机的 `PATH`。

Verify the package from the download directory with `sha256sum -c` on Linux, `shasum -a 256 -c` on macOS, or `Get-FileHash -Algorithm SHA256` in PowerShell and compare the digest. Open **Settings → Plugins → Offline tools → Import offline package** and install it on a connected local or SSH target. For a direct-only target, the host administrator can install the tool on the target’s `PATH`.

## 制作插件 / Build a plugin

使用当前仓库的脚本和 Node.js 22.12 或更新版本。从上游获取与目标机匹配的原生可执行文件，核对版本、来源以及上游提供的摘要或签名，并保留同版本许可证。`rg` 使用官方归档解压后的 `rg` 或 `rg.exe`。`ccusage` 使用对应平台包中的原生 `ccusage` 或 `ccusage.exe`。 [ccusage 原生程序来源](https://ccusage.com/guide/installation#native-binary) · [ccusage 发布记录](https://github.com/ccusage/ccusage/releases)

Use the repository scripts with Node.js 22.12 or newer. Obtain the native executable and license for the same upstream version, and check the source and any upstream digest or signature. Use `rg` or `rg.exe` from the official ripgrep archive. For ccusage, use the native `ccusage` or `ccusage.exe` from the corresponding platform package. [ccusage native distribution](https://ccusage.com/guide/installation#native-binary)

从仓库根目录运行。示例为 QingCode `0.0.5` 制作 Linux x64 的 ripgrep `16.0.0` 包。`--version` 填上游工具版本，`--release` 填 QingCode 版本。

Run from the repository root. This example packages ripgrep `16.0.0` for Linux x64 and QingCode `0.0.5`. Pass the upstream version to `--version` and the QingCode version to `--release`.

```text
node --experimental-strip-types scripts/package-rg-plugin.mjs --tool rg --version 16.0.0 --platform linux-x64 --binary /path/to/rg --license /path/to/LICENSE-MIT --license /path/to/UNLICENSE --release 0.0.5
node --experimental-strip-types scripts/upload-release-plugins.mjs next-v0.0.5 --check
```

制作 ccusage 时，按 `@ccusage/ccusage-<平台值>` 找到官方平台包。例如 Linux x64 可用 `npm pack @ccusage/ccusage-linux-x64@<上游版本>` 获取指定版本的归档。解压后把 `--binary` 指向 `package/bin/ccusage`，Windows 使用 `package/bin/ccusage.exe`。同时设置 `--tool ccusage`、上游 `--version` 与对应 `--license`。 [ccusage 官方平台包列表](https://github.com/ccusage/ccusage/blob/main/apps/ccusage/package.json#L31-L39)

For ccusage, use the official `@ccusage/ccusage-<platform>` package. For example, `npm pack @ccusage/ccusage-linux-x64@<upstream version>` gets an archive for Linux x64. After extracting it, point `--binary` to `package/bin/ccusage` or `package/bin/ccusage.exe` on Windows. Pass `--tool ccusage`, the upstream `--version` and the matching `--license`. [Official ccusage platform packages](https://github.com/ccusage/ccusage/blob/main/apps/ccusage/package.json#L31-L39)

默认在 `release/plugins/<QingCode 版本>/` 生成 `.qnplugin` 和 `.qnplugin.sha256`。同一插件包可在支持 v1 的 QingCode 版本之间复用。`--check` 完全离线，可通过 `--dir` 检查其他目录。完成后在对应平台上导入、安装，并运行一次搜索或用量报表。 [离线工具插件规范](design/offline-tool-plugins.md)

The default output directory is `release/plugins/<QingCode version>/`. A package can be reused with QingCode releases that support format v1. `--check` runs offline and accepts `--dir` for a different directory. Import and install the package on a matching target, then verify search or usage reports. [Offline tool plugin format](design/offline-tool-plugins.md)

### ripgrep 上游归档 / Upstream ripgrep archives

| 目标平台 / Target | 插件平台值 / Platform | 官方发布包 / Archive | SHA-256 |
| --- | --- | --- | --- |
| Windows x64 | `win32-x64` | [ZIP][win-x64] | [校验 / Checksum][win-x64-sha] |
| Windows ARM64 | `win32-arm64` | [ZIP][win-arm64] | [校验 / Checksum][win-arm64-sha] |
| Linux x64 | `linux-x64` | [tar.gz][linux-x64] | [校验 / Checksum][linux-x64-sha] |
| Linux ARM64 | `linux-arm64` | [tar.gz][linux-arm64] | [校验 / Checksum][linux-arm64-sha] |
| macOS Intel | `darwin-x64` | [tar.gz][mac-x64] | [校验 / Checksum][mac-x64-sha] |
| macOS Apple Silicon | `darwin-arm64` | [tar.gz][mac-arm64] | [校验 / Checksum][mac-arm64-sha] |

清单使用 [ripgrep 16.0.0 的官方发布文件](https://github.com/BurntSushi/ripgrep/releases/tag/16.0.0)，Linux 选用 musl 包。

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
