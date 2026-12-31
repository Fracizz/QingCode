# QingCode website

The [website](https://qingcode.pages.dev/) and the [original Workers address](https://qingcode.waryaml.workers.dev/) both serve the static files in `public/`. The site is published on its own. You don't need to install the project's dependencies or build the apps.

## Languages

| Address | Language |
|---|---|
| `/` | English. Also the default for search engines |
| `/zh/` | Simplified Chinese |

On a first visit, `/` sends browsers whose first language is Chinese to `/zh/`. This is the same rule the apps use, see the [i18n conventions](../../docs/i18n.md). Once a visitor uses the language link, `/` follows that choice. `/zh/` never redirects, so a shared Chinese link always opens in Chinese. To share the English page with someone who has a Chinese browser, use `/?lang=en`.

## Change the site

| File | Contents |
|---|---|
| `src/en.mjs`, `src/zh.mjs` | All text. Both files must have the same structure |
| `src/render.mjs` | Page template shared by both languages |
| `public/styles.css`, `public/app.js` | Styles and behavior, edited directly |
| `public/404.html` | Page for unknown addresses. It picks the language in the browser |
| `public/index.html`, `public/zh/index.html` | Generated. Don't edit them by hand |

After any change to `src/`, `styles.css`, or `app.js`, run these commands from the repository root with Node.js 22.12 or later, then commit the generated pages. The first command also updates the version in the CSS and JavaScript addresses, so browsers don't keep old copies.

```sh
node apps/website/src/build.mjs
pnpm exec vitest run apps/website
```

The tests check that the generated pages are current, both languages cover the same content, and links to site files, anchors, and repository documents exist. They also compare the Chinese Hub prompt with the text block in the [Cloudflare guide](../hub/cloudflare.md). When that prompt changes, update the English version in `src/en.mjs` too.

To preview, run this command and open the [local home page](http://localhost:8080/). Opening the HTML files directly doesn't work because asset addresses start at the site root.

```sh
python3 -m http.server 8080 --directory apps/website/public
```

`app.js` reads the latest stable release and its packages from GitHub. If you change that logic, check that it still skips the offline and Hub server packages. When the API is unavailable, the download list links to the Releases page.

## Screenshots and fonts

Screenshots come from `docs/screenshots/` and use sample data. Convert each one to WebP at full size and at the smaller width, in both `public/assets/en/` and `public/assets/zh/`. Desktop files use the suffix `-1920` and phone files use `-800`. `og.jpg` in each folder is the 1200 × 630 link preview image.

Red Hat Display and Red Hat Text are served from `public/assets/fonts/` under the SIL Open Font License. Chinese text uses the visitor's system font.

## Publish

Upload only `public/`. Keep the Wrangler configuration, credentials, and local handoff notes outside it. Check the Wrangler account in an authorized environment first. Then run both commands from the repository root. The first updates the Pages production site, and the second updates the original Worker.

```sh
npx wrangler@4 pages deploy apps/website/public --project-name qingcode --branch main
npx wrangler@4 deploy --config apps/website/wrangler.jsonc
```

`main` is the production branch name set in the Pages project. Direct uploads use your local files, so you don't need to switch Git branches. After publishing, check both addresses: the language redirect and link, enlarged screenshots, the download link for each platform, and [copying the Hub prompt](https://qingcode.pages.dev/#hub).
