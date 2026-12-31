## 中文

**Android 与电脑版兼容性** 无强关联。Android 可单独升级，仍可与 0.0.15 电脑版配对和重连。使用下方 Codex 恢复功能时，请将配对电脑和目标机服务一并更新到 0.0.16。旧版网关仍按原方式发送消息。

**QingCode Hub 服务器** 现有中继无需先升级。要使用新版网页登录和管理功能，请先升级 Hub，再更新提供网页访问的电脑。Hub 重启后需要重新登录网页。

- 在空闲的 Codex 持久对话中切换模型，下次发送前会重新连接原对话，保留历史。仅调整思考强度时无需重连。
- Codex 首次响应等待超过 60 秒且没有可见进展时，可选择重新连接并重试或创建分支重试。仅在确认原轮次已中断后重发，未选择重试时不会自动重发。临时侧聊仍可手动停止。
- 打开对话时可先预览历史。目标机后台升级后，可继续已中断的对话。
- 新增可选的消息翻译（测试版）。可查看发送原文、按需翻译单条回复，或为不同智能体设置自动翻译。
- Hub 网页支持使用账户和密码登录、切换在线电脑和桌面或手机布局。管理员可在网页管理用户和设备。

## English

**Android desktop compatibility** No strong dependency. Android can update independently and still pair and reconnect with desktop 0.0.15. Update the paired desktop and target service to 0.0.16 for Codex recovery. Earlier gateways keep their existing send behavior.

**QingCode Hub server** Existing relays can stay on their current version. For web sign-in and administration, update the Hub first and then the computer providing web access. Sign in again after restarting the Hub.

- Change models in an idle, persistent Codex conversation and the next send reconnects to that conversation with its history intact. Changing reasoning effort alone skips reconnection.
- After 60 seconds without visible progress on a first response, eligible Codex turns offer a choice of retrying in place or in a new branch. A retry requires your action and confirmation that the original turn stopped. Temporary side chats retain the stop action.
- Preview conversations while history loads and continue interrupted conversations after a background service upgrade.
- Optional message translation is available in beta. View the original text, translate individual replies on demand or set automatic translation per agent.
- Sign in to the Hub with an account and password, switch online computers and choose a phone or desktop layout. Administrators can manage users and devices from a browser.
