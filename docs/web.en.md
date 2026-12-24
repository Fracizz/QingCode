# Web version

[简体中文](./web.md)

Use QingCode on your computer from a browser, with no client to install. The desktop app's built-in gateway serves the pages, so **the computer and QingCode must stay running**. Tasks in progress continue after you close the page.

There are two interfaces:

| | Mobile web app | Full workbench |
|---|---|---|
| Path | `/web/` | `/web/workbench/` |
| Best for | iPhones, other phones, and tablets | A browser on another computer, with a window at least 1024 pixels wide |
| What you can do | Chat, answer approvals, use terminals, and browse (read-only) or download project files | Use the desktop interface: chat, file editing, Git, terminals, run configurations, connections, and settings |
| Address | HTTP or HTTPS | HTTPS, or `http://localhost` in a browser on the same computer |
| Authorization | Sign in with the pairing password or pairing information | Sign in, then enable it for that device on the computer |

## Open the mobile web app

1. On the computer, enable the gateway in **Settings → Mobile access → Direct access** and set a pairing password.
2. Under **Direct access → Mobile web app**, turn on **Enable web HTTP on the same port as Android** and save.
3. Connect the phone to the same local network as the computer. Scan the web QR code or open the copied link, such as `http://192.168.1.23:38500/web/`, then enter the pairing password.

HTTP is not encrypted, so use it only on a trusted local network. For access from outside, use an HTTPS reverse proxy or a [self-hosted Hub](../apps/hub/README.md) (Chinese).

## Open the full workbench

The full workbench requires a version later than v0.0.10. It can run terminal commands, change files, and manage connections. **It grants the same access as sitting at the computer**, so it is off by default. Enable it only for your own devices.

1. Enter an HTTPS address in **Mobile access → Direct access → Addresses → External web app address** and save. On a local network, you can use `https://<computer IP>:38500`.
2. Open `/web/` at that address in the browser and sign in. If you use the computer's self-signed certificate, check and trust it the first time.
3. On the computer, open **Mobile access → My devices**, select **⋯** next to that browser, then choose **Allow full workbench** and confirm.
4. Refresh the page and choose **Full workbench** on the **Connect** page.

Revoking the permission or removing the device disconnects the page immediately.

## Differences from the desktop app

- The built-in web preview, app updates, sleep prevention, and opening files in their default program are available only in the desktop app.
- Mobile access settings and settings import and export are available only on the computer.
- The browser reserves shortcuts such as `Ctrl+N`, `Ctrl+T`, and `Ctrl+W`.
- To send files to a terminal, drag and drop them. Pasting files is not supported.
- After you change a connection in one window, refresh other open windows to see the change.

## FAQ

**"Up to 4 workbench pages can be open"**: your network does not support WebSocket. If you use Nginx, forward WebSocket as shown in the [reverse proxy example](./tasks/T45-mobile-web.md#反向代理) (Chinese) to remove the limit.

**The Full workbench entry is missing**: widen the browser window to at least 1024 pixels, then refresh.

For FRP, reverse proxies, and implementation details, see the [mobile web notes](./tasks/T45-mobile-web.md) (Chinese).
