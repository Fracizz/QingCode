# 插件下载清单 / Plugin downloads

## 下载与安装 / Download and install

插件按「工具 + 上游版本」单独发布，所有支持插件格式 v1 的 QingCode 版本共用同一份附件。上游不升级时不重复发布。

Plugins are published once per tool and upstream version, and every QingCode release that supports plugin format v1 uses the same assets.

| 工具 / Tool | 上游版本 / Upstream | 下载 / Download |
| --- | --- | --- |
| ripgrep (`rg`) | 16.0.0 | [plugin-rg-16.0.0](https://github.com/Fracizz/QingCode/releases/tag/plugin-rg-16.0.0) |
| ccusage | 20.1.2 | [plugin-ccusage-20.1.2](https://github.com/Fracizz/QingCode/releases/tag/plugin-ccusage-20.1.2) |

优先使用能访问的当地可信发布镜像，选择与表中相同的发行标签，从 **Assets** 下载 `QingCode-Next-plugin-<工具>-<上游版本>-<平台>.qnplugin`。使用官方 Release 的同名 `.sha256` 文件校验。镜像缺少附件时，用表中的官方链接下载。平台按运行 QingCode Server 的目标机选择。例如 Windows 电脑连接 Linux x64 目标时，选 `linux-x64`。发布源都没有对应附件时，可按下文自行制作。

Prefer a trusted regional mirror that carries the same release tag. Download the `.qnplugin` from **Assets** and get the matching `.sha256` from the official release. If the mirror lacks the asset, use the official link in the table. Choose the platform of the machine running QingCode Server. For a Windows desktop connected to a Linux x64 target, choose `linux-x64`. If neither source has the asset, you can build it using the instructions below.

1. 在下载目录校验文件。Linux 可用 `sha256sum -c <文件>.qnplugin.sha256`，macOS 可用 `shasum -a 256 -c <文件>.qnplugin.sha256`。Windows 可在 PowerShell 中运行 `Get-FileHash <文件>.qnplugin -Algorithm SHA256`，将输出与 `.sha256` 的摘要对照。
2. 桌面端打开 **设置 → 插件 → 离线工具 → 导入离线包**，选择 `.qnplugin`，再选择已连接的本机或 SSH 目标安装。纯直连目标可由管理员将工具安装到目标机的 `PATH`。

Verify the package from the download directory with `sha256sum -c` on Linux, `shasum -a 256 -c` on macOS, or `Get-FileHash -Algorithm SHA256` in PowerShell and compare the digest. Open **Settings → Plugins → Offline tools → Import offline package** and install it on a connected local or SSH target. For a direct-only target, the host administrator can install the tool on the target’s `PATH`.

## 制作插件 / Build a plugin

使用当前仓库的脚本和 Node.js 22.12 或更新版本，从仓库根目录运行。`scripts/plugin-sources.json` 记录各工具的上游版本。批量脚本会下载 6 个平台的官方归档，用上游摘要校验后解包并制作插件。rg 使用 ripgrep 官方发布包及其 `.sha256`，ccusage 使用 npm 上的 `@ccusage/ccusage-<平台>` 原生包及 registry 的 integrity 摘要。 [ccusage 原生程序来源](https://ccusage.com/guide/installation#native-binary)

Run the repository scripts from the root with Node.js 22.12 or newer. `scripts/plugin-sources.json` pins each upstream version. The batch script downloads the official archives for all six platforms, checks the upstream digests, and builds the packages.

```text
node --experimental-strip-types scripts/release-plugins.mjs
node --experimental-strip-types scripts/release-plugins.mjs --tool rg --platform linux-x64
node --experimental-strip-types scripts/release-plugins.mjs --check
```

产物在 `release/plugins/<工具>-<上游版本>/`。脚本按平台复用：GitHub 上已发布的附件直接跳过，本地已有且校验通过的不再下载。上游下载需要加速时，可使用当前网络的可信 HTTPS 代理，在构建终端设置 `HTTPS_PROXY` 和 `NODE_USE_ENV_PROXY=1`。完成后在对应平台上导入、安装，并运行一次搜索或用量报表。 [离线工具插件规范](design/offline-tool-plugins.md)

Output goes to `release/plugins/<tool>-<upstream version>/`. Assets already published on GitHub are skipped and valid local packages are reused. If upstream downloads need acceleration, use your network's trusted HTTPS proxy by setting `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1` in the build shell. Import and install the package on a matching target, then verify search or usage reports. [Offline tool plugin format](design/offline-tool-plugins.md)

手工制作单个包时，可将官方可执行文件和许可证交给 `scripts/package-rg-plugin.mjs`，用 `--help` 查看参数。

To package a single binary by hand, pass the executable and license to `scripts/package-rg-plugin.mjs`. Run it with `--help` for options.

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
