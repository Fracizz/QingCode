(() => {
  'use strict'
  const $ = selector => document.querySelector(selector)
  const $$ = selector => document.querySelectorAll(selector)

  // Remember the language the visitor picked, so the English page stops following the browser.
  $$('.lang').forEach(link => link.addEventListener('click', () => {
    const lang = link.lang.startsWith('zh') ? 'zh' : 'en'
    try {
      localStorage.setItem('qingcode-lang', lang)
    } catch {
      if (lang === 'en') link.search = '?lang=en'
    }
    link.hash = location.hash
  }))

  const nav = $('#nav')
  const menu = $('.menu')
  function setMenu(open) {
    nav.classList.toggle('open', open)
    menu.setAttribute('aria-expanded', String(open))
    menu.setAttribute('aria-label', open ? menu.dataset.close : menu.dataset.open)
  }
  menu.addEventListener('click', () => setMenu(!nav.classList.contains('open')))
  document.addEventListener('click', event => {
    if (!menu.contains(event.target)) setMenu(false)
  })
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && nav.classList.contains('open')) {
      setMenu(false)
      menu.focus()
    }
  })

  const dialog = $('dialog')
  const large = dialog.querySelector('.large')
  const image = large.querySelector('img')
  const original = dialog.querySelector('a')
  $$('.shot').forEach(link => link.addEventListener('click', event => {
    if (!dialog.showModal || event.ctrlKey || event.metaKey || event.shiftKey) return
    event.preventDefault()
    const source = link.querySelector('img')
    image.src = original.href = link.href
    image.alt = source.alt
    // Screenshots are captured at about twice the CSS size, so "actual" shows them at half their pixels.
    large.style.setProperty('--w', source.getAttribute('width'))
    large.classList.remove('actual')
    dialog.showModal()
  }))
  dialog.addEventListener('click', event => {
    if (event.target === dialog || event.target === large) dialog.close()
  })
  image.addEventListener('click', event => {
    const x = event.offsetX / image.clientWidth
    const y = event.offsetY / image.clientHeight
    if (large.classList.toggle('actual')) {
      large.scrollLeft = image.clientWidth * x - large.clientWidth / 2
      large.scrollTop = image.clientHeight * y - large.clientHeight / 2
    }
  })

  const copy = $('#copy-hub')
  const prompt = $('#hub-prompt')
  const copyLabel = copy.textContent
  let resetCopy
  copy.hidden = false
  copy.addEventListener('click', async () => {
    clearTimeout(resetCopy)
    try {
      await navigator.clipboard.writeText(prompt.value)
      copy.textContent = copy.dataset.copied
    } catch {
      prompt.focus()
      prompt.select()
      copy.textContent = copy.dataset.failed
    }
    resetCopy = setTimeout(() => { copy.textContent = copyLabel }, 3000)
  })

  // A failed or rate-limited API call leaves the static release links intact.
  const repo = 'https://api.github.com/repos/Fracizz/QingCode'
  const packages = {
    'win-x64': /-x64\.exe$/i,
    'mac-arm64': /-macos-arm64\.dmg$/i,
    'mac-x64': /-macos-x64\.dmg$/i,
    'linux-x64': /-linux-x64\.tar\.gz$/i,
    android: /-android\.apk$/i,
  }
  async function readGitHub(path) {
    try {
      const response = await fetch(repo + path)
      if (response.ok) return await response.json()
    } catch {
      // The page also works offline.
    }
  }
  readGitHub('').then(data => {
    if (Number.isInteger(data?.stargazers_count)) {
      $('[data-stars]').textContent = data.stargazers_count.toLocaleString(document.documentElement.lang)
    }
  })

  // Leave the choice to the visitor when the chip is unknown, as on iPads and most Macs outside Chromium.
  async function detectDownload() {
    const ua = navigator.userAgent
    if (/Android/i.test(ua)) return 'android'
    if (/iPhone|iPad|iPod|CrOS/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return
    let cpu
    try {
      cpu = await navigator.userAgentData?.getHighEntropyValues(['architecture', 'bitness'])
    } catch {
      // Browsers may decline to share processor details.
    }
    const x64 = cpu?.architecture
      ? cpu.architecture === 'x86' && cpu.bitness === '64'
      : /Win64|x86_64|x64/.test(ua) && !/arm|aarch64/i.test(ua)
    if (/Windows/.test(ua) && x64) return 'win-x64'
    if (/Linux/.test(ua) && x64) return 'linux-x64'
    if (/Macintosh/.test(ua) && cpu?.bitness === '64') {
      if (cpu.architecture === 'arm') return 'mac-arm64'
      if (cpu.architecture === 'x86') return 'mac-x64'
    }
  }
  const preferred = detectDownload()
  readGitHub('/releases/latest').then(async release => {
    if (release?.tag_name) {
      $$('[data-version]').forEach(item => { item.textContent = release.tag_name.replace(/^next-/, '') })
    }
    if (!Array.isArray(release?.assets)) return
    const key = await preferred
    $$('[data-download]').forEach(link => {
      const pattern = packages[link.dataset.download]
      const asset = release.assets.find(item => !/(?:^|-)(?:offline|hub)(?:-|\.|$)/i.test(item.name) && pattern.test(item.name))
      if (!asset?.browser_download_url) return
      link.href = asset.browser_download_url
      if (key !== link.dataset.download) return
      link.classList.add('here')
      const primary = $('#primary')
      primary.href = link.href
      primary.querySelector('span').textContent = primary.dataset.label.replace('{name}', link.querySelector('b').textContent)
    })
  })
})()
