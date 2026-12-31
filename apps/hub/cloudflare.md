# 用 Cloudflare 免费连接 QingCode Hub

把下面这段提示词复制给能操作本机 Chrome 和 Linux 主机的 AI 助手。

```text
请使用本机已登录 Cloudflare 的 Chrome 浏览器，帮我完成 QingCode Hub
免费远程访问配置，让 Android 手机在外网也能连接电脑。

项目仓库 https://github.com/Fracizz/QingCode
先读 Hub 部署说明 https://github.com/Fracizz/QingCode/blob/master/apps/hub/README.md
安装包优先从当地可信镜像下载，并按官方发行版的校验清单核对。镜像缺包时使用 https://github.com/Fracizz/QingCode/releases/latest
Cloudflare 私网路由指南 https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/private-net/cloudflared/connect-cidr/

1. 检查常开的 Linux 主机，复用已有 Hub。若尚未安装，按上述来源选择
   对应版本的 Hub 部署包，用固定内网 IPv4 和 TCP 16003 部署。
2. 在 Chrome 中打开 dash.cloudflare.com，使用 Zero Trust 免费版。
   在 Hub 主机上运行 cloudflared，为 Hub 的内网 IP 添加 /32 私网路由。
3. 允许我的邮箱注册设备，为手机配置 Traffic and DNS 模式，
   在 Split Tunnels 的 Include 列表中加入同一个 /32 地址。
4. 检查 Hub 和隧道是否在线。告诉我团队名，给我一条在私有终端生成
   普通用户登录码的命令，再指导我用 Cloudflare One Agent 登录，
   在 QingCode 扫码配对，关闭 Wi-Fi 验证连接。

如果无法确定目标主机或 Cloudflare 账号，先问我。
不要开通付费服务、开放公网端口或覆盖现有配置。
不要在对话中输出密码、令牌或登录码。
```
