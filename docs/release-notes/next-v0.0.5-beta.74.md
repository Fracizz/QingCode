## 中文

**Android 与电脑版兼容性** 无强关联。可以单独升级 Android，并继续连接当前受支持的电脑版。「已禁用」状态由支持此功能的电脑版同步。

- 电脑版可在「设置 → 连接」逐台启用或禁用已保存的远程目标。禁用会断开目标并停止自动重连，手机也会显示「已禁用」。
- 定时任务可在提示词中选择并插入项目技能。已发送消息中的技能标记可以点击打开对应文件。
- 电脑和手机的提问卡片用绿色勾选标明已选项。手机的断线和版本提示会避开 Android 状态栏。
- Codex 握手使用固定的 QingCode 客户端版本，SSH 部署继续按实际 Server 构建版本判断更新。

Windows 和 Android 安装包构建自提交 `bf663677`。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and continues to work with supported desktop versions. The Disabled status is synced by desktop versions that support it.

- Enable or disable individual saved remote targets in Settings → Connections. Disabling a target disconnects it and stops automatic reconnection. Mobile also shows the target as Disabled.
- Select and insert project skills in scheduled task prompts. Open a skill file directly from its marker in a sent message.
- Question cards use green checkmarks for selected answers on desktop and mobile. Connection and version notices stay below the Android status bar.
- Codex receives a fixed QingCode client version during initialization. SSH deployment still checks the actual server build version for updates.

The Windows and Android packages were built from commit `bf663677`.
