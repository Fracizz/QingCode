## 中文

**Android 与电脑版兼容性** 无强关联。可以单独升级 Android，当前受支持的电脑版可继续配合使用。Claude 终端聊天和 QingCode Hub 仍需要电脑版 `0.0.7` 或更高版本。

- 电脑版重启或更新后自动打开退出前正在看的对话，运行中的任务接着显示进度。对话所在 SSH 主机关闭了自动连接或需要输入密码时，仍按原启动页面显示。
- 电脑和手机会保留上次读取的 Codex 重置卡，未取得实时结果时也能查看，刷新后才能使用。从未读取过时会提示刷新。
- 电脑版检查更新时压缩读取发布列表并延长等待时间，减少网络较慢时找不到镜像下载源的情况。两个下载源都有安装包时，可自行选择从发布镜像或 GitHub 下载。
- 修复 Claude 侧边对话和新分支在发送首条消息前不显示模型的问题。原对话仍在终端中运行时，会沿用它当前的思考强度。
- 复制已发送的消息时会保留开头的技能命令。电脑版还可复制消息中的图片，并粘贴到同一窗口的输入框。引用原文后不再保留高亮。
- 修复电脑版侧栏拖动排序时，拖过首行或末行后松手会弹回原位的问题。现在按预览位置落下，移出侧栏列表后松手则取消。

本版应用代码来自提交 `143c35ff`。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and continues to work with supported desktop versions. Claude terminal chat and QingCode Hub still require desktop `0.0.7` or later.

- After a restart or update, the desktop app reopens the conversation you were viewing, and running tasks continue to show progress. If its SSH host has automatic connection turned off or needs a password, the usual startup page appears instead.
- Desktop and mobile keep the last Codex reset credits they read, so you can view them before live results arrive. Refresh before using one. If they have never been read, the app prompts you to refresh.
- Desktop update checks now read compressed release lists and wait longer, so the mirror download source is less likely to be missed on slow networks. When both sources have the installer, you can choose the release mirror or GitHub.
- Fixed Claude side chats and new branches not showing the model before the first message. If the original conversation is still running in a terminal, its current effort level carries over.
- Copying a sent message now keeps its leading skill command. On desktop, images in the message are copied too and can be pasted into a composer in the same window. Quoted text is no longer left highlighted.
- Fixed desktop sidebar items snapping back when dragged past the first or last row. They now land where the preview shows, and releasing outside the sidebar list cancels the move.

The app code for this release comes from commit `143c35ff`.
