# QingCode 官网

[官网](https://qingcode.pages.dev/) 和 [原 Workers 地址](https://qingcode.waryaml.workers.dev/) 共用 `public/` 中的静态文件。官网独立发布，无需安装项目依赖或构建客户端。

## 本地预览

从仓库根目录运行以下命令，然后打开 [本地首页](http://localhost:8080/)。

```sh
python3 -m http.server 8080 --directory apps/website/public
```

## 更新内容

- 在 `public/index.html` 中修改文案，在 `public/styles.css` 中调整布局。页面里的 Hub 提示词与 [Cloudflare 配置指南](../hub/cloudflare.md) 的文本代码块保持一致。
- `public/app.js` 从 GitHub 读取最新稳定版和安装包。修改下载逻辑时，检查标准包是否排除了离线包与 Hub 服务端包。接口不可用时，下载列表仍可跳转到 Releases。
- 更新界面预览时使用演示数据。按 [项目预览约定](../../AGENTS.md#开发与验收) 截图，把 WebP 文件放到 `public/assets/`。更换文件名时同步检查首页、分享图和脚本中的截图路径。

## 发布

仅上传 `public/`。Wrangler 配置、登录信息和本地交接文档都应放在公开目录之外。发布前在已授权的环境中核对 Wrangler 账号。从仓库根目录分别执行以下两条命令，第一条更新 Pages 生产站，第二条更新原 Worker。

```sh
npx wrangler@4 pages deploy apps/website/public --project-name qingcode --branch main
npx wrangler@4 deploy --config apps/website/wrangler.jsonc
```

`main` 是 Pages 项目配置的生产分支名。直接上传会使用本地文件，无需切换 Git 分支。发布后在两个地址检查截图切换与放大、各平台下载链接，以及 [Hub 提示词复制](https://qingcode.pages.dev/#hub)。
