# T45 手机网页版

Safari and Android share the mobile interface. Direct browser connections use the computer's gateway and pairing settings. The shared Hub uses account sign-in. Closing the page leaves running tasks on the computer and target services.

## Shared Hub entry

The shared [Hub portal](../../apps/hub/README.md#网页版访问) authenticates before routing to a computer. Each selection uses a grant for a computer belonging to the signed-in account. The portal reopens the last online computer or selects the first online computer by name. The desktop and mobile workspaces expose a computer menu. Automatic and manual layouts are in that menu on desktop and on the connection page on mobile. Automatic layout keeps touch tablets on the mobile workspace at any width. The mobile connection page lists the account's computers and switches between them. Pairing instructions below apply to direct connections.

## 局域网直连

1. 在电脑的「设置 → 远程访问」开启网关并设置配对密码。
2. 在「手机网页版」勾选「启用网页 HTTP，与 Android 共用监听端口」并保存。手机网关的默认端口是 `38500`。Android 继续使用 HTTPS，Safari 可在同端口用 HTTP 打开网页。
3. 将 iPhone 和电脑接入同一个局域网，在「直连访问 → 手机网页版」选择并复制电脑的局域网地址，例如 `http://192.168.1.23:38500/web/`，也可用 iPhone 相机扫描桌面显示的网页二维码。打开后输入配对密码，或在「导入连接信息」粘贴电脑复制的完整文本、单独配对链接，或拍摄、选择手机版的配对二维码。导入后检查电脑名称，点「登录」。网页先核对当前网关报告的指纹，再向当前网页来源提交密码。
4. 要从主屏幕打开，可在 Safari 共享菜单选择「添加到主屏幕」。网页「连接」菜单可退出登录，电脑的「我的设备」可移除浏览器。

HTTP 传输配对密码和对话内容时没有加密，适合可信局域网。公网访问建议采用 HTTPS，并在入口配置访问控制和按访问来源限速。

Web 登录和 Android 配对在网关按 TCP 对端 IP 共用失败计数。第 10 次连续输错时返回 429 并锁定 10 分钟，响应的 `Retry-After` 提供剩余秒数。配对成功、锁定到期或 10 分钟内没有新的密码错误会清零。已登录设备可继续使用现有会话。

原来配置过独立网页端口的设置会自动切换到手机网关端口。更新旧书签或主屏幕入口后，在新地址重新登录一次。

## FRP TCP 转发

FRP 可用一个 TCP 映射同时转发 Android HTTPS 和网页 HTTP。例如 `localPort = 38500`、`remotePort = 7001`。启用网页 HTTP 后，同机 FRP 客户端通过 `127.0.0.1` 连接网关时，可以直接用 `http://<公网 IP>:7001/web/` 登录，电脑端可留空网页外部地址和对外地址。

用域名访问时，在电脑「远程访问 → 连接地址 → 对外地址」保存 `frp.example.com:7001`，Safari 打开 `http://frp.example.com:7001/web/`。若只用于网页，可在「连接地址 → 网页版外部地址」粘贴完整链接，或填写 `http://frp.example.com:7001`。电脑生成对外分享链接和二维码时使用已经保存的地址。

```toml
[[proxies]]
name = "qingcode-mobile"
type = "tcp"
localIP = "127.0.0.1"
localPort = 38500
remotePort = 7001
```

## 浏览器功能

- 浏览器标签页和主屏幕入口使用 QingCode 品牌图标。
- 触屏浏览器把手机页面缩进桌面宽度的布局视口时，页面按实际窗口宽度恢复文字、触控区域和窄屏布局。
- 浏览器返回键和侧滑返回先关闭当前弹层或文件预览，再返回会话列表等上一级页面。到达工作台或连接根页后，浏览器按自身历史返回。
- 在对话输入框添加图片，沿用图片压缩设置和发送限额。可解码的 HEIF 会转为 JPEG。
- 在项目文件列表或预览页下载原文件。确认后由浏览器接管，单个文件上限 512 MiB。
- 在「连接 → 添加其他电脑」粘贴网页地址，或拍摄、选择桌面显示的网页二维码。最多保存 20 台其他电脑，可修改备注、地址，长按拖动排序或移除。地址和备注仅保存在当前网站，切换时打开对应网页，各台电脑分别登录。已有常用地址时收起登录页的导入区，宽屏并排显示登录和电脑列表。
- 在当前标签页刷新工作台或对话时，网页先向电脑验证会话，再尝试回到原页面。HTTPS 网页可在标签页内加密暂存近期对话和阅读位置，退出登录清除当前标签页的副本。网关重启会使旧副本失效。HTTP、旧网关和不支持加密存储的浏览器仅在内存保留正文，刷新后需在线重新读取。完全离线时无法重新加载网页。
- 网页版连接新版电脑网关时，在线期间就将符合条件的已保存待发消息交给电脑代发。旧网关在切到后台或离开时尝试交接。返回前台时重新接入并补回事件。iOS 可挂起网页，下载进度和后台存续由浏览器管理。
- 本地连接数据就绪后即可操作，聊天和文件预览资源按需加载。网关按照浏览器的 `Accept-Encoding` 提供构建时压缩的脚本和样式。
- 直连和 Hub（含反向代理）均可通过受信任的 HTTPS 地址在「应用设置」主动开启网页通知。iOS 需 16.4 或更新版本，并从主屏幕打开网页 App。推送只为最近打开的对话发送通用审批和结束提醒。屏幕常亮仅在支持 Screen Wake Lock 的 HTTPS 页面前台生效，iOS 主屏幕网页 App 需 18.4 或更新版本。

- 在对话输入框粘贴或拖入图片，在终端对话和终端草稿中粘贴或拖入任意文件（单个上限 700 KB，图片会先压缩）。剪贴板同时带有文字时按文字粘贴。

## 完整工作台

浏览器打开 `/web/workbench/` 可使用桌面界面，包括对话、侧聊、文件编辑、Git、终端、运行配置、连接和设置。电脑上的 QingCode 需要保持运行，手机继续使用 `/web/`。

For Hub access, open **My devices → Web access → Desktop web app**, sign in and check the computer name at the bottom left. This grants desktop access including files and terminal commands. Remove the browser to end access for that session.

For direct access, use HTTPS or localhost and sign in with the pairing password. Allow desktop web access in the device menu on the computer. Refresh the mobile connection page and select the desktop view at widths of 1024 px or more.

设计要点：

- 每个页面有独立的后端会话和目标连接，由目标服务按多个客户端处理，与再开一台电脑相同。关闭页面立即释放，断线 60 秒内可续接，消息不丢不重。同时打开的页面数不限。
- 会话方法采用白名单。远程访问、配置导入导出、旧版导入和离线包导入只能在电脑上操作，网页不能给设备授权，也读不到配对密码。收回授权、撤销设备、关闭网关或修改网页地址会立即断开。
- `events` 是下行长连接，优先用 WebSocket，不占浏览器对同一地址的 HTTP/1.1 连接名额。`send` 用 POST 按批次上行。代理不转发 WebSocket，或浏览器拒绝自签证书的 WebSocket 时，自动退回 HTTP 长连接，这时每个浏览器最多打开 4 个页面，超出时页面会说明原因。
- 内置网页预览、应用更新、阻止休眠、用默认程序打开文件依赖 Electron，网页不提供。Ctrl+N、Ctrl+T、Ctrl+W 等由浏览器占用。终端粘贴文件请用拖放，浏览器不开放剪贴板中的文件列表。
- 一端新增或修改连接后，其他已打开的窗口需要刷新才能看到。

## 反向代理

如需用自定义地址访问，在「网页版外部地址」填写代理提供的 HTTP 或 HTTPS 网站地址，或直接粘贴带 `/web` 或 `/web/` 的页面链接。将 `/web` 和 `/web/` 下的请求转发至手机网关。代理需保留客户端的 `Host` 和 `Origin`，关闭响应缓冲和缓存，以便 `/web/events` 持续接收事件。网关每 20 秒发送心跳。网关按 TCP 对端限速，多个浏览器经同一代理接入时会共用代理的 IP。

同一台电脑上的 Nginx 可将下面这段放入对外提供 HTTP 或 HTTPS 的 `server`，它通过 Android 网关端口与桌面通信。`proxy_ssl_trusted_certificate` 填写桌面用户数据目录下的 `mobile/cert.pem`。手机网关重新生成证书后，同步更新代理使用的证书，再重载代理。

其中 `map` 放在 `http` 块，用于转发完整工作台的 WebSocket。旧配置没有这几行也能用，但最多同时打开 4 个工作台页面。

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      '';
}

location ~ ^/web(?:/|$) {
    proxy_pass https://127.0.0.1:38500;
    proxy_ssl_server_name on;
    proxy_ssl_name localhost;
    proxy_ssl_trusted_certificate /path/to/mobile/cert.pem;
    proxy_ssl_verify on;
    proxy_set_header Host $http_host;
    proxy_set_header Origin $http_origin;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 120s;
    # 完整工作台上传附件时，单个请求最多 24 MiB。
    client_max_body_size 24m;
}
```

## 验收

- Android WebView 与手机网页版共用 `apps/mobile/web/src` 下的组件、布局和主题。修改共用样式后，从仓库根运行 `node apps/mobile/web/build-both.mjs`。它生成两端资源，并逐份校验 CSS 产物一致。
- 发布仍走各自的入口。手机网页版随桌面更新，部署后重新打开 `/web/` 即可加载当前资源。Android 随 APK 更新。
- 运行 `pnpm check`，覆盖网页登录会话、设备撤销、来源校验、事件分块和 Android 网关回归。
- 运行 `pnpm --filter @qn/desktop build`。桌面构建将网页和主屏幕图标写入 `apps/desktop/out/main/mobile-web`，现有桌面安装器收录该目录。Android 继续使用 `pnpm --filter @qn/mobile build:web` 生成 APK 内的页面。
- 在 iPhone Safari 用与 Android 相同的局域网端口打开网页，验证连接页、密码登录、粘贴和配对二维码导入、重开后恢复登录状态及撤销。有 FRP 或反向代理时，再验证对外地址的登录、事件流及 Android 证书校验。
- 从会话列表打开对话、文件预览和弹层，连续使用 Safari 的返回键或侧滑逐层返回。交替使用界面内返回键，确认每次只返回一级，回到根页后可以离开网页。
- 在夸克等 Android 浏览器用手机模式和电脑版模式打开同一网页，检查字号、底栏触控区域、单栏对话、旋转和软键盘。
- 在 Safari 和主屏幕入口分别验证历史、流式回复、审批和中断。锁屏后恢复，或在链路仍可达时切换 Wi-Fi／蜂窝，检查回复和待审批是否补齐。
- 检查软键盘开合、旋转、安全区和项目终端快捷键。验证 iPhone 相册与 HEIF、拍摄或导入二维码、切换另一台电脑、下载到「文件」、屏幕常亮和主屏幕通知。
