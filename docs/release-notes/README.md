# Android 发版兼容性声明

包含 Android APK 的 Beta 和正式发行版都在 `docs/release-notes/<标签>.md` 提供双语升级说明。例如标签 `next-v0.0.5-beta.45` 使用 `docs/release-notes/next-v0.0.5-beta.45.md`。在打标签前，将说明放入该标签指向的提交。发布工作流在打包前校验中英文声明。GitHub 发布页和 Android 应用内升级说明都显示这些内容，同步到 Gitee 时保留两段正文。

发版前用上一版已发布的电脑版本验证新版 Android 的配对、重连和本次受影响的功能。`无强关联` 表示本次更新可独立安装，原本受支持的电脑版仍可配合使用。有强关联时，写出最低、指定或受支持的电脑版版本范围，并说明影响范围、旧版电脑上的表现和升级顺序。两端使用同一发行标签时，仍按实际兼容性填写。Android 允许运行不同发行版本，并在网关声明不受支持的连接协议时提示更新。

## 可以独立更新

```markdown
## 中文

**Android 与电脑版兼容性** 无强关联。可以单独升级 Android，当前受支持的电脑版可继续配合使用。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and continues to work with supported desktop versions.
```

## 需要配套电脑版

以下版本号和功能仅用于演示填写方式。

```markdown
## 中文

**Android 与电脑版兼容性** 有强关联。新版会话恢复需要电脑版 `0.0.5-beta.45` 或更高版本。连接旧版电脑时仍可打开会话，但断线后需要手动重开。请先升级配对的电脑，再更新 Android。

## English

**Android desktop compatibility** Strong dependency. The new session recovery requires desktop `0.0.5-beta.45` or later. Sessions can still be opened with older desktops, but they must be reopened manually after a disconnect. Update the paired desktop before updating Android.
```

把各语言的其他更新内容写在兼容性声明之后。打标签前可在仓库根目录检查说明格式。

```sh
node scripts/validate-release-notes.mjs docs/release-notes/next-v0.0.5-beta.45.md
```

## 桌面标准版和离线版

本地打包默认出标准版，Beta 和正式版规则相同。`python3 scripts/qn-package.py desktop --offline` 可单独构建 Windows 离线版。省略 `desktop` 时还会构建 Android 和 Hub。直接调用 electron-builder 时设置 `QINGCODE_PACKAGE_VARIANT=offline`。

GitHub 的 `next-v*` 标签流水线为 Windows x64、Linux x64、macOS arm64 和 x64 同时生成两种桌面包。标准版保留原文件名，离线版在扩展名前加 `-offline`，例如 `*-x64-offline.exe`、`*-linux-x64-offline.tar.gz`、`*-macos-arm64-offline.dmg`。Android 和两个架构的 Hub 各构建一次，全部文件列入同一份 SHA256 清单。Gitee 同步两种 Windows 包和一个 APK。Windows 应用内更新沿用当前安装类型，旧包按标准版处理。

离线版只额外携带 Linux x64（glibc）SSH 主机所需的 Node.js。标准版可按需下载同一版本，两者共用远端缓存。升级该运行时时，同步更新 `apps/desktop/src/shared/linuxNodeRuntime.json` 的版本和两项摘要，以及 `apps/desktop/build/node-runtime/` 的压缩文件与许可。

## QingCode Hub 部署包

每个 Beta 和正式发行版都附带 `QingCode-Next-<版本>-hub-linux-x64.tar.gz` 和 `QingCode-Next-<版本>-hub-linux-arm64.tar.gz`，并列入 `SHA256SUMS-<版本>.txt`。`scripts/qn-package.py` 默认打包时在本机从同一提交编译，需要 Go。发布流水线也会生成这两份文件。用本地产物发布时，把它们和安装包、APK、校验清单一起上传。Hub 有改动时，在双语说明中写明是否需要先升级服务器。Gitee 镜像只同步 Windows 和 Android 附件。

补发指定版本时单独运行以下命令。

```sh
python scripts/package_hub.py 0.0.7-beta.67 <输出目录> next-v0.0.7-beta.67
```

## Gitee 更新镜像

Windows 和 Android 默认检查 [QingCode 的 Gitee 镜像](https://gitee.com/FrancizTest_admin/qing-code/releases)。构建其他镜像时，用环境变量 `QINGCODE_GITEE_RELEASE_REPOSITORY` 指定其 `owner/repo`。GitHub Actions 使用同名仓库变量。本地用 `scripts/qn-package.py` 打包时，它会把该配置传给 Windows 构建机。中文界面在同一个版本可从两处下载时，优先展示 Gitee。

`QingCode Next Gitee Mirror` 使用既有的 `GITEE_TOKEN` 仓库密钥。流水线等到 GitHub 发行版公开、Windows 和 Android 附件齐全，而且 Gitee 上的发行标签与 GitHub 一致后，再上传附件和双语升级说明。Windows 安装包超过单附件大小时会切成分片，客户端校验合并后的文件。两个发布源使用同一份安装包。同一标签指向新提交后重新发布时，脚本先删除 Gitee 上由旧提交构建的发行版，再上传新附件。手动补发时，用 `QINGCODE_GITEE_RELEASE_REPOSITORY` 指定镜像，用 `GITEE_ACCESS_TOKEN` 提供发布令牌。

```sh
node scripts/publish-gitee-release.mjs next-v0.0.5-beta.47 release
```
