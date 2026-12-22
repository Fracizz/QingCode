## 中文

**Android 与电脑版兼容性** 无强关联。本次只发布 Windows 安装包，不含 Android、macOS、Linux 和 Hub 部署包。手机可继续使用已安装的版本。

- 文件标签右键新增「在文件资源管理器中显示」，在系统文件管理器中选中该文件，当前项目以外的本机文件也可使用。远程目标上的文件不显示此项。
- Claude 终端聊天中排队的技能可以引导到本轮，由 Claude 决定何时调用。只能由用户直接调用的技能仍需使用「插入」，或等本轮结束自动发送。
- 修复 SSH 连接的 Linux 和 macOS 主机使用 nvm、fnm 或 Volta 时，可能找不到 Node 或 Agent 的问题。升级 Agent 时使用原安装所属的 npm。
- 自定义 Agent 程序路径支持 `~/…` 和相对路径，以目标机的用户主目录为准。
- 交付卡片点「审阅」直接打开源代码管理，可接着暂存和提交。读不到 Git 状态时仍打开本轮改动审阅。
- 设置分区「移动端访问」「连接」改名为「远程访问」「远程连接」，并补充 QingCode Hub 三步接入引导。

本版应用代码来自提交 `6dd8d460`。安装包未做代码签名，Windows 可能显示安全提示。

## English

**Android desktop compatibility** No strong dependency. This release contains only the Windows installer, without Android, macOS, Linux, or Hub packages. Phones can keep using the installed version.

- The file tab context menu adds Reveal in File Explorer, which selects the file in the system file manager. It also works for local files outside the current project. It is not shown for files on remote targets.
- Queued skills in Claude terminal chat can now steer the current turn, and Claude decides when to run them. Skills that only you can run still need Insert, or are sent when the turn ends.
- Fixed Node or agents sometimes not being found on Linux and macOS hosts over SSH that use nvm, fnm, or Volta. Agent updates now use the npm that owns the existing installation.
- Custom agent executable paths accept `~/…` and relative paths, resolved from the home directory on the target.
- Review on the delivery card opens source control directly, so you can continue to stage and commit. If Git status cannot be read, it still opens the review of this turn's changes.
- The mobile access and connection settings sections have been renamed to describe remote access and remote connections, and QingCode Hub setup now has a three-step guide.

The app code for this release comes from commit `6dd8d460`. The installer is not code signed, so Windows may show a security prompt.
