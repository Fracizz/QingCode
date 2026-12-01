# T45 手机网页版

Safari 与 Android 共用手机界面。每个网页地址对应一台保持在线的电脑，由桌面网关访问已有的本机及 SSH 目标。网页默认打开「连接」页，可输入配对密码，或导入手机连接信息。已有有效会话时直接显示已配对电脑及工作台导航。浏览器使用独立的设备记录，关闭网页后，正在执行的任务继续由电脑和目标服务托管。

## 局域网直连

1. 在电脑的「设置 → 手机连接」开启网关并设置配对密码。
2. 在「手机网页版」勾选「启用网页 HTTP，与 Android 共用监听端口」并保存。手机网关的默认端口是 `38500`。Android 继续使用 HTTPS，Safari 可在同端口用 HTTP 打开网页。
3. 将 iPhone 和电脑接入同一个局域网，复制桌面列出的网页地址，例如 `http://192.168.1.23:38500/web/`，也可用 iPhone 相机扫描桌面显示的网页二维码。打开后输入配对密码，或在「导入连接信息」粘贴电脑复制的完整文本、单独配对链接，或拍摄、选择手机版的配对二维码。导入后检查电脑名称，点「登录」。网页先核对当前网关报告的指纹，再向当前网页来源提交密码。
4. 要从主屏幕打开，可在 Safari 共享菜单选择「添加到主屏幕」。网页「连接」菜单可退出登录，电脑的「已配对设备」可撤销浏览器授权。

HTTP 传输配对密码和对话内容时没有加密，适合可信局域网。公网访问建议采用 HTTPS，并在入口配置访问控制和按访问来源限速。

Web 登录和 Android 配对在网关按 TCP 对端 IP 共用失败计数。第 10 次连续输错时返回 429 并锁定 10 分钟，响应的 `Retry-After` 提供剩余秒数。配对成功、锁定到期或 10 分钟内没有新的密码错误会清零。已登录设备可继续使用现有会话。

原来配置过独立网页端口的设置会自动切换到手机网关端口。更新旧书签或主屏幕入口后，在新地址重新登录一次。

## FRP TCP 转发

FRP 可用一个 TCP 映射同时转发 Android HTTPS 和网页 HTTP。例如 `localPort = 38500`、`remotePort = 7001`，在电脑「手机连接 → 对外地址」保存 `frp.example.com:7001`，并启用网页 HTTP。Android 使用 `frp.example.com:7001`，Safari 打开 `http://frp.example.com:7001/web/`。

只给网页配置外部地址时，可直接在「网页版外部地址」粘贴上述完整链接，或填写 `http://frp.example.com:7001`，同时启用网页 HTTP。

```toml
[[proxies]]
name = "qingcode-mobile"
type = "tcp"
localIP = "127.0.0.1"
localPort = 38500
remotePort = 7001
```

## 浏览器功能

- 浏览器标签页和主屏幕入口使用 QingCode Next 品牌图标。
- 在对话输入框添加图片，沿用图片压缩设置和发送限额。可解码的 HEIF 会转为 JPEG。
- 在项目文件列表或预览页下载原文件。确认后由浏览器接管，单个文件上限 512 MiB。
- 在「连接 → 添加其他电脑」粘贴网页地址，或拍摄、选择桌面显示的网页二维码。已添加地址保存在当前网站的浏览器存储中。切换时打开对应网页，各台电脑分别登录。
- 网页版连接新版电脑网关时，在线期间就将符合条件的已保存待发消息交给电脑代发。旧网关在切到后台或离开时尝试交接。返回前台时重新接入并补回事件。iOS 可挂起网页，下载进度和后台存续由浏览器管理。
- 本地连接数据就绪后即可操作，聊天和文件预览资源按需加载。网关按照浏览器的 `Accept-Encoding` 提供构建时压缩的脚本和样式。
- 「应用设置」的网页通知需要受信任的 HTTPS 和 iOS 16.4 或更新版本的主屏幕网页 App，并由用户开启。推送只为最近打开的对话发送通用审批和结束提醒。屏幕常亮仅在支持 Screen Wake Lock 的 HTTPS 页面前台生效，iOS 主屏幕网页 App 需 18.4 或更新版本。

## 反向代理

如需用自定义地址访问，在「网页版外部地址」填写代理提供的 HTTP 或 HTTPS 网站地址，或直接粘贴带 `/web` 或 `/web/` 的页面链接。将 `/web` 和 `/web/` 下的请求转发至手机网关。代理需保留客户端的 `Host` 和 `Origin`，关闭响应缓冲和缓存，以便 `/web/events` 持续接收事件。网关每 20 秒发送心跳。网关按 TCP 对端限速，多个浏览器经同一代理接入时会共用代理的 IP。

同一台电脑上的 Nginx 可将下面这段放入对外提供 HTTP 或 HTTPS 的 `server`，它通过 Android 网关端口与桌面通信。`proxy_ssl_trusted_certificate` 填写桌面用户数据目录下的 `mobile/cert.pem`。手机网关重新生成证书后，同步更新代理使用的证书，再重载代理。

```nginx
location ~ ^/web(?:/|$) {
    proxy_pass https://127.0.0.1:38500;
    proxy_ssl_server_name on;
    proxy_ssl_name localhost;
    proxy_ssl_trusted_certificate /path/to/mobile/cert.pem;
    proxy_ssl_verify on;
    proxy_set_header Host $http_host;
    proxy_set_header Origin $http_origin;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 120s;
}
```

## 验收

- Android WebView 与手机网页版共用 `apps/mobile/web/src` 下的组件、布局和主题。修改共用样式后，从仓库根运行 `node apps/mobile/web/build-both.mjs`。它生成两端资源，并逐份校验 CSS 产物一致。
- 发布仍走各自的入口。手机网页版随桌面更新，部署后重新打开 `/web/` 即可加载当前资源。Android 随 APK 更新。
- 运行 `pnpm check`，覆盖网页登录会话、设备撤销、来源校验、事件分块和 Android 网关回归。
- 运行 `pnpm --filter @qn/desktop build`。桌面构建将网页和主屏幕图标写入 `apps/desktop/out/main/mobile-web`，现有桌面安装器收录该目录。Android 继续使用 `pnpm --filter @qn/mobile build:web` 生成 APK 内的页面。
- 在 iPhone Safari 用与 Android 相同的局域网端口打开网页，验证连接页、密码登录、粘贴和配对二维码导入、重开后恢复登录状态及撤销。有 FRP 或反向代理时，再验证对外地址的登录、事件流及 Android 证书校验。
- 在 Safari 和主屏幕入口分别验证历史、流式回复、审批和中断。锁屏后恢复，或在链路仍可达时切换 Wi-Fi／蜂窝，检查回复和待审批是否补齐。
- 检查软键盘开合、旋转、安全区和项目终端快捷键。验证 iPhone 相册与 HEIF、拍摄或导入二维码、切换另一台电脑、下载到「文件」、屏幕常亮和主屏幕通知。
