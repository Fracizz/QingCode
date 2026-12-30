## 中文

**Android 与电脑版兼容性** 无强关联。Android 可单独升级，仍可连接受支持的旧版电脑版。要查看流量统计并使用按需加载的图片缩略图，请同时升级电脑版。旧版网关仍可查看连接日志。

**QingCode Hub 服务器** 现有中继服务无需先升级。新版部署包内置 hubctl，可管理多个 Hub、查看在线设备和撤销设备授权。

- 手机重连时按需补读对话，减少重复传输。项目文件支持只读预览不超过 2 MiB 的文本，超限时可下载查看。
- 编辑排队消息时可以添加附件。修复编辑后早期消息消失、等待中的答复丢失和对话运行状态未及时刷新的问题。
- 快速停止 Agent 时，已受理的开场消息在历史刷新和翻页后仍显示在原来的轮次。
- 桌面端改进长对话自动跟随、图片预览和目标机文件链接。宽屏设置页并排显示设备与远程连接。
- Server 升级时等待 Codex 释放会话锁，降低重连后恢复会话失败的风险。
- 更新应用图标，改善 Windows 小尺寸显示和浅色更新弹窗中的图标轮廓。修复 Android 浅色启动闪屏。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and continues to work with supported older desktops. Update the desktop as well for traffic statistics and on-demand thumbnails. Connection logs remain available with older gateways.

**QingCode Hub server** Existing relays can stay on their current version. The new package includes hubctl to manage multiple Hubs, list connected devices and revoke device access.

- Mobile reconnects fetch missing chat history incrementally to reduce duplicate transfers. Preview text files up to 2 MiB in read-only mode or download larger files.
- Add attachments when editing queued messages. Fixes preserve earlier messages and queued answers and refresh the conversation's running status.
- If you stop an agent before it echoes your opening message, the accepted message stays in its original turn when you refresh or load older history.
- Desktop improves scrolling in long chats, image previews and links to files on target machines. Wide settings windows show devices and remote connections side by side.
- Server upgrades wait for Codex to release thread locks so conversations can resume reliably after reconnecting.
- Updated icons improve legibility at small Windows sizes and in the light update dialog. Android fixes a startup flash in light mode.
