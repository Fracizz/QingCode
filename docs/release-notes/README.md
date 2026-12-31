# Android 发版兼容性声明

包含 Android APK 的 Beta 和正式发行版都在 `docs/release-notes/<标签>.md` 提供双语升级说明。例如标签 `next-v0.0.5-beta.45` 使用 `docs/release-notes/next-v0.0.5-beta.45.md`。在打标签前，将说明放入该标签指向的提交。发布工作流在打包前校验中英文声明。GitHub 发布页和 Android 应用内升级说明都显示这些内容，同步到 Gitee 时保留两段正文。

发版前用上一版已发布的电脑版本验证新版 Android 的配对、重连和本次受影响的功能。`无强关联` 表示本次更新可独立安装，原本受支持的电脑版仍可配合使用。有强关联时，写出最低、指定或受支持的电脑版版本范围，并说明影响范围、旧版电脑上的表现和升级顺序。两端使用同一发行标签时，仍按实际兼容性填写。Android 允许运行不同发行版本，并在网关声明不受支持的连接协议时提示更新。

## 发版前复盘检查

由负责发版的 Agent 在本地执行，覆盖所有平台。用上一发行标签替换命令中的 `PREVIOUS`。

1. 用 `git log --oneline PREVIOUS..HEAD` 列出全部提交，按 `git diff --name-only PREVIOUS..HEAD` 归类变动模块。
2. 用 `rg -n '模块名|关键词' docs/postmortem` 查找[已有复盘](../postmortem/README.md)，逐条写明对应提交、是否可能重犯及依据。没有对应记录的模块注明无匹配。
3. 对可能重犯或无法判断的条目先核对代码并执行相应验证，记录结果和耗时再发版。无需接入 CI 或调用额外模型服务。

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

## 桌面标准版和集成版

本地默认出标准版。单独测试 Windows 集成版可用 `python3 scripts/qn-package.py desktop --offline`。直接调用 electron-builder 时设置 `QINGCODE_PACKAGE_VARIANT=offline`。打集成包时构建机从 Node.js 官网获取 Windows x64 ZIP，也可在构建机设置 `QINGCODE_WINDOWS_NODE_ZIP` 指向预置的官方 ZIP，两种方式都要校验固定摘要。

GitHub 的 `next-v*` 标签流水线为 Windows x64、Linux x64、macOS arm64 和 x64 构建标准版。仅正式版额外为这四种目标独立构建集成版，在扩展名前加 `-offline`，例如 `*-x64-offline.exe`。Android 和两个架构的 Hub 各构建一次。Beta 的 7 个产物或正式版的 11 个产物列入同一份 SHA256 清单。Gitee 只同步 Windows 标准版、APK 和校验清单。Windows 集成版仅从 GitHub 获取正式版更新，旧包按标准版处理。

### SSH 运行时归档

发版时独立运行 `scripts/archive-node-runtimes.sh`。脚本根据 `apps/desktop/src/shared/nodeRuntimes.json` 按 Node 版本补齐 GitHub 上 `node-runtime-v*` 的官方压缩包，已有同名附件不重复上传。归档使用预发布标记，不占用 Latest，也不参与桌面版本比较。脚本与应用发布并行，归档失败时可单独重试该任务。客户端先查远端私有缓存和电脑本地文件，再尝试 GitHub 归档及 Node.js 官网，均校验固定摘要。

集成版额外携带 Linux x64（glibc）和 Windows x64 运行时。升级运行时时，更新共享清单中的版本、官方压缩包及可执行文件的 SHA-256。Linux x64 还要更新 `apps/desktop/build/node-runtime/` 的单文件 gzip 与许可。Windows x64 使用官方 ZIP，部署时只提取 node.exe。

### Hub 和 TLS 的 Server 签名更新

在 GitHub Actions 配置一对专用的 Ed25519 发布密钥。下表中的值均为单行 Base64。

| 配置位置 | 名称 | 编码 |
| --- | --- | --- |
| Repository variables | `QINGCODE_SERVER_UPDATE_PUBLIC_KEY` | 公钥的 SPKI DER |
| Repository secrets | `QINGCODE_SERVER_SIGNING_KEY` | 私钥的 PKCS#8 DER |

首次配置可在仓库外的受控目录执行以下命令。妥善备份私钥，后续版本复用同一对密钥。私钥只用于独立签名步骤，不能写入仓库、安装包、任务输出或日志。

```sh
umask 077
mkdir qn-signing && cd qn-signing || exit 1
openssl genpkey -algorithm Ed25519 -out key.pem
openssl pkey -in key.pem -pubout -outform DER | openssl base64 -A > public.b64
openssl pkcs8 -topk8 -nocrypt -in key.pem -outform DER | openssl base64 -A > private.b64
```

先设置私钥，再设置公钥。缺少公钥时流水线会给出警告，沿用未签名打包流程，Hub 和 TLS 自动更新关闭。本地默认也不签名。配置公钥后，签名步骤缺失私钥或密钥不匹配都会中止打包。首次安装或更换信任公钥需要通过本机或 SSH 部署一次带新公钥的 Server。

打开签名后，每个标签共用一份 Server。桌面打包时验签，安装包内保留脚本和签名清单。GitHub 另附 `qn-server-update.json` 和 `qn-server.cjs.br`，连同原有产物，Beta 校验清单共 9 项，正式版共 13 项。发布正式版时将对应的 `next-v*` 设为 Latest。Hub 复用已有加密连接转发，不需要保管签名密钥或更新包。

- 运行中的 Server 开启直连监听或账户节点后，首次定时检查在启动约 1 分钟后，此后每 24 小时通过 GitHub Latest 检查正式版，联网失败约 1 小时后重试。关闭这两种入口后停止自动更新。目标机和桌面都不能访问 GitHub 时，已安装的新桌面包仍可提供签名更新。
- 电脑连接时先发送签名清单。目标机验证发布公钥、版本、最低 Node 版本和脚本摘要，按对应标签下载，无法下载时由电脑中转。正式版拒绝 Beta，Beta 可随较新的 Beta 桌面包升级。只在提高最低 Node 版本且当前运行时不满足时，才会按目标平台准备私有 Node。缺少适配版本时需通过本机或 SSH 更新。
- 更新先暂存，空闲时通过 `ensure --replace` 复核并切换。启动失败时尝试恢复上一个可用版本，同一失败版本冷却 6 小时。新版本会短暂断开原连接，重连沿用既有授权。签名或摘要校验失败时保留当前服务。

## QingCode Hub 部署包

每个 Beta 和正式发行版都附带 `QingCode-Next-<版本>-hub-linux-x64.tar.gz` 和 `QingCode-Next-<版本>-hub-linux-arm64.tar.gz`，并列入 `SHA256SUMS-<版本>.txt`。`scripts/qn-package.py` 默认打包时在本机从同一提交编译，需要 Go。发布流水线也会生成这两份文件。用本地产物发布时，把它们和安装包、APK、校验清单一起上传。Hub 有改动时，在双语说明中写明是否需要先升级服务器。Gitee 镜像只同步 Windows 和 Android 附件。

补发指定版本时单独运行以下命令。

```sh
python scripts/package_hub.py 0.0.7-beta.67 <输出目录> next-v0.0.7-beta.67
```

## Gitee 更新镜像

用户下载时优先选择提供同版本附件的当地可信镜像。GitHub 保留全量官方附件和校验清单。Windows 标准版和 Android 可通过构建环境变量 `QINGCODE_GITEE_RELEASE_REPOSITORY` 增加 Gitee 发布镜像，值为 `owner/repo`。GitHub Actions 使用同名仓库变量。本地用 `scripts/qn-package.py` 打包时，它会把该配置传给 Windows 构建机。同一版本有两个来源时，Windows 更新窗口默认选中 GitHub，可手动切换。Android 会为每个来源显示独立的下载按钮。

`QingCode Gitee Mirror` 在设置镜像仓库变量后运行，使用 `GITEE_TOKEN` 仓库密钥。流水线等到 GitHub 发行版公开、Windows 和 Android 附件齐全，而且 Gitee 上的发行标签与 GitHub 一致后，再上传附件和双语升级说明。Windows 安装包超过单附件大小时会切成分片，客户端校验合并后的文件。两个发布源使用同一份安装包。同一标签指向新提交后重新发布时，脚本先删除 Gitee 上由旧提交构建的发行版，再上传新附件。

Gitee 的 1 GB 配额由仓库和发行版附件共用。镜像和插件上传前按 900 MB 发行版附件预算计算本次需要的空间，断点续传只预留缺少的文件。空间不足时，从最旧的 `next-v*` 发行版开始，只清理在 GitHub 同标签有公开备份的镜像附件，保留最新一个完整正式版和 Beta、发行说明、Git 标签、插件及旧版 QingCode 附件。历史安装包可从 GitHub 下载。若预计清理后空间仍不足，脚本会报出差额并在删除前停止。Gitee 仍可能因为仓库其他附件用尽公共配额而拒绝上传。

手动补发需要 Node.js 24 或以上。用 `QINGCODE_GITEE_RELEASE_REPOSITORY` 指定镜像，用 `GITEE_ACCESS_TOKEN` 提供发布令牌，可用 `GH_TOKEN` 查询 GitHub 公开备份以提高 API 额度。手动上传与镜像工作流错开执行。

```sh
node scripts/publish-gitee-release.mjs next-v0.0.5-beta.47 release
```
