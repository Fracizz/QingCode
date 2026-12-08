# T31 Windows 本机 ConPTY

范围：
- `packages/server/src/terminal/**`（Windows 后端、默认 shell 与测试）。
- `packages/server/build.mjs`（从已准备的桌面依赖复制 Windows x64 预编译包到现有 server 资源目录）。

依据：`docs/spikes/terminal.md` §4、`docs/mvp.md` §2 和 §5。预编译实现使用 [@lydell/node-pty](https://github.com/lydell/node-pty) 对应的 Windows x64 平台包。

1. 在 Windows x64 Electron 启动的本机 daemon 按需加载 ConPTY；经 SSH 部署的 server 仍只上传单文件。
2. 接入默认 shell、输入输出、resize、退出与关闭。Windows 可经 PowerShell 调用系统 ConPTY，供本机未加载预编译模块和 SSH 单文件部署时使用。两个后端均不可用时返回 `pty_unavailable`。daemon 启动后在后台用系统自带编译器把同一份 C# 编译成 `~/.qingcode/conpty/qn-conpty-<源码哈希>.exe`，之后打开终端直接运行它，本机实测单次启动从约 2.5 秒降到约 170 毫秒。编译未完成、失败或 exe 无法运行时，回退为 PowerShell 即时编译。
3. 单测覆盖后端适配。系统 ConPTY 已在 10.87 的隔离 daemon 中通过中文交互、Ctrl+C、resize、断线接回和退出码验收。Electron 安装与升级及 SSH 链路仍待验。 [Windows 验收 §9](../windows-acceptance.md#9-桌面终端)
4. 保持目标连接，关闭阻止升级的最后一个终端后，检查 Server 自动升级并重连。新版 Server 复用已有空闲计时器回复等待请求，旧版由桌面每分钟检查一次。

如需验证可选预编译路径，由总管准备 `@lydell/node-pty` 及同版本 `@lydell/node-pty-win32-x64` 以验证 Electron ABI 和安装后加载。打包沿用 Electron 的 `extraResources`，将已准备的预编译包放在 ASAR 外的 `resources/server/conpty`。
