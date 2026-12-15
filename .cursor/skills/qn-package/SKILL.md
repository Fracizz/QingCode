---
name: qn-package
description: 为当前 QingCode Next 项目构建 beta（BT）或正式版。用于打包、出包、打 BT、打正式版以及 Windows 安装包或 Android APK 请求。默认构建两个平台并把校验过的产物取回本机。
---

# QingCode Next 打包

在当前仓库根目录运行 `python scripts/qn-package.py`。默认在 `windows-91295`（10.87）上并行构建同版本的 Windows x64 NSIS 安装包和 Android APK。使用现有工具链，按历史最高编号递增 beta 序号。所选平台全部成功并校验后归档。默认的 all 目标还会在本机用 Go 从同一提交编译 Linux x64 与 arm64 的 QingCode Hub 部署包，与安装包、APK 写入同一份校验清单。传输目录在 `D:/Code/QingCode-next/release/.qn-transfers`，通过 agent-cli-x 的 `qn-transfer:` 访问。构建机按产物时间保留最近两个版本，同时清理旧版归档、桌面构建输出、过期传输目录和超过一天的未完成传输目录。也会清理旧下载目录下符合相同条件的打包目录。取回后再次验证 SHA-256，将产物和 `SHA256SUMS-<版本>.txt` 放入仓库根的 `release/`，本机也仅保留最近两个版本。

- 「all」或「BT」使用一次默认命令。独立打包请求共用构建目录和版本归档，会在构建机排队。只有用户明确要求「正式版」或 `stable` 时才加 `--stable`。
- 单独打 Windows 或 Android 时分别追加 `desktop` 或 `android`。用户指定基础版本时加 `--base-version X.Y.Z`。用户明确要求产物留在构建机时才加 `--remote-only`。
- 打包源为当前 Git 提交。用户要求把未提交代码也打入时，先确认其提交授权。打包本身使用 `--publish never`。提交、推送源代码或发布产物分别按用户授权处理。发布到 GitHub 时必须同时上传安装包、APK、两份 Hub 部署包和校验清单，缺少 Hub 包时先按[发版说明](../../../docs/release-notes/README.md)补齐。
- 监控任务直到所选目标完成。传输中断时，从日志中的传输路径取回构建机仍保留的同一版本，按 `SHA256SUMS` 校验并归档到本机 `release/`，再运行 `node apps/desktop/build/release-retention.mjs` 清理本机旧版本。交付时给出版本、源提交和产物的可点击文件链接。缺依赖时报告具体名称。

后续修改此技能时，以本目录为源，通过 `cs-skills-deploy` 的 `--project <仓库根目录>` 同步到 Codex、Cursor 和 Claude 项目目录。
