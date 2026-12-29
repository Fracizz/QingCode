(() => {
  'use strict';
  const header = document.querySelector('header');
  const menu = header.querySelector('.menu');

  function setMenu(open) {
    header.classList.toggle('open', open);
    menu.setAttribute('aria-expanded', String(open));
    menu.setAttribute('aria-label', open ? '关闭菜单' : '打开菜单');
  }
  function updateBar() {
    header.classList.toggle('scrolled', window.scrollY > 8);
  }
  updateBar();
  window.addEventListener('scroll', updateBar, { passive: true });
  menu.addEventListener('click', () => setMenu(!header.classList.contains('open')));
  document.addEventListener('click', event => {
    if (!menu.contains(event.target)) setMenu(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && header.classList.contains('open')) {
      setMenu(false);
      menu.focus();
    }
  });
  window.matchMedia('(max-width: 900px)').addEventListener('change', () => setMenu(false));

  // 首屏只演示跨设备操作，不连接真实主机或发送命令。
  const examples = {
    claude: ['给订单接口补上测试，跑一下看看。', '已补齐订单创建和取消的测试用例。', 'orders', 42, 3],
    codex: ['修复重复扣款的问题，再跑一遍测试。', '已为支付重试加上重复请求检查。', 'payments', 18, 6],
    pi: ['给搜索加上防抖，跑一下相关测试。', '已设置输入停顿 300 毫秒后再搜索。', 'search', 16, 4],
  };
  const demo = document.querySelector('.demo');
  const decisions = demo.querySelector('.decision');
  const replay = demo.querySelector('.replay');
  const run = demo.querySelector('.run');
  function showDecision(state) {
    const pending = state === 'pending';
    run.dataset.state = state;
    run.querySelector('span').textContent = { pending: '等待审批', allow: '测试通过', reject: '已拒绝' }[state];
    run.querySelector('use').setAttribute('href', { pending: '#clock', allow: '#check', reject: '#cross' }[state]);
    decisions.hidden = !pending;
    replay.hidden = pending;
  }
  const agents = document.querySelectorAll('[data-agent]');
  agents.forEach(button => button.addEventListener('click', () => {
    agents.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
    const [request, explanation, file, added, removed] = examples[button.dataset.agent];
    demo.querySelector('.reply img').src = button.querySelector('img').src;
    demo.querySelector('.reply b').textContent = button.textContent;
    demo.querySelector('.request').textContent = request;
    demo.querySelector('.explain').textContent = explanation;
    demo.querySelector('.diff span').textContent = file + (file === 'orders' ? '.test.ts' : '.ts');
    demo.querySelector('.diff b').textContent = '+' + added;
    demo.querySelector('.diff em').textContent = '−' + removed;
    demo.querySelector('.command code').textContent = 'pnpm test ' + file;
    showDecision('pending');
  }));
  decisions.querySelectorAll('button').forEach(button => button.addEventListener('click', () => {
    showDecision(button.dataset.decision);
    replay.focus({ preventScroll: true });
  }));
  replay.addEventListener('click', () => {
    showDecision('pending');
    decisions.querySelector('button').focus({ preventScroll: true });
  });

  const stage = document.querySelector('.stage');
  const preview = document.querySelector('#preview');
  const screenshot = preview.querySelector('img');
  const zoom = document.querySelector('.zoom');
  const views = document.querySelectorAll('[data-view]');
  const phones = document.querySelector('.phones');
  const descriptions = {
    claude: screenshot.alt,
    codex: 'Codex 为商品搜索增加防抖，右侧查看代码差异',
  };

  views.forEach(button => {
    button.addEventListener('click', () => {
      const key = button.dataset.view;
      views.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
      stage.hidden = zoom.hidden = key === 'mobile';
      phones.hidden = !stage.hidden;
      if (stage.hidden) return;
      screenshot.alt = descriptions[key];
      screenshot.src = preview.href = zoom.href = 'assets/v14-' + key + '.webp';
    });
  });

  const dialog = document.querySelector('dialog');
  const large = dialog.querySelector('.large');
  const image = large.querySelector('img');
  for (const link of [preview, zoom, ...phones.querySelectorAll('a')]) {
    link.addEventListener('click', event => {
      if (!dialog.showModal || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      image.src = link.href;
      image.alt = link.querySelector('img')?.alt ?? screenshot.alt;
      large.classList.remove('actual');
      dialog.showModal();
    });
  }
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
  image.addEventListener('click', event => {
    const x = event.offsetX / image.clientWidth;
    const y = event.offsetY / image.clientHeight;
    if (large.classList.toggle('actual')) {
      large.scrollLeft = image.clientWidth * x - large.clientWidth / 2;
      large.scrollTop = image.clientHeight * y - large.clientHeight / 2;
    }
  });

  const hub = document.querySelector('#hub');
  const promptText = hub.querySelector('textarea');
  const copyHub = hub.querySelector('button');
  function showHub() {
    if (location.hash === '#hub') hub.open = true;
  }
  showHub();
  window.addEventListener('hashchange', showHub);
  document.querySelector('a[href="#hub"]').addEventListener('click', () => { hub.open = true; });
  copyHub.hidden = false;
  let resetCopy;
  copyHub.addEventListener('click', async () => {
    clearTimeout(resetCopy);
    try {
      await navigator.clipboard.writeText(promptText.value);
      copyHub.textContent = '已复制';
    } catch {
      promptText.focus();
      promptText.select();
      copyHub.textContent = '已选中，请手动复制';
    }
    resetCopy = setTimeout(() => { copyHub.textContent = '复制提示词'; }, 3000);
  });

  // A failed or rate-limited API call leaves the static release links intact.
  const repo = 'https://api.github.com/repos/Fracizz/QingCode';
  const packages = {
    'win-x64': /-x64\.exe$/i,
    'mac-arm64': /-macos-arm64\.dmg$/i,
    'mac-x64': /-macos-x64\.dmg$/i,
    'linux-x64': /-linux-x64\.tar\.gz$/i,
    android: /-android\.apk$/i,
  };
  async function readGitHub(path) {
    try {
      const response = await fetch(repo + path);
      if (response.ok) return await response.json();
    } catch {
      // The page also works offline.
    }
  }
  readGitHub('').then(data => {
    if (Number.isInteger(data?.stargazers_count)) {
      document.querySelector('#starCount').textContent = data.stargazers_count.toLocaleString('zh-CN');
    }
  });
  // 无法区分芯片架构时让用户手动选包，尤其是 iPad 和 Intel / Apple 芯片的 Mac。
  async function detectDownload() {
    const ua = navigator.userAgent;
    if (/Android/i.test(ua)) return 'android';
    if (/iPhone|iPad|iPod|CrOS/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return;
    let cpu;
    try {
      cpu = await navigator.userAgentData?.getHighEntropyValues(['architecture', 'bitness']);
    } catch {
      // 浏览器可以拒绝提供处理器信息。
    }
    const x64 = cpu?.architecture
      ? cpu.architecture === 'x86' && cpu.bitness === '64'
      : /Win64|x86_64|x64/.test(ua) && !/arm|aarch64/i.test(ua);
    if (/Windows/.test(ua) && x64) return 'win-x64';
    if (/Linux/.test(ua) && x64) return 'linux-x64';
    if (/Macintosh/.test(ua) && cpu?.bitness === '64') {
      if (cpu.architecture === 'arm') return 'mac-arm64';
      if (cpu.architecture === 'x86') return 'mac-x64';
    }
  }
  const primary = document.querySelector('#primary');
  const preferred = detectDownload();
  readGitHub('/releases/latest').then(async release => {
    if (release?.tag_name) {
      document.querySelectorAll('#version, [data-version]').forEach(item => {
        item.textContent = release.tag_name.replace(/^next-/, '');
      });
    }
    if (!Array.isArray(release?.assets)) return;
    const key = await preferred;
    document.querySelectorAll('[data-download]').forEach(link => {
      const pattern = packages[link.dataset.download];
      const asset = release.assets.find(item => !/(?:^|-)(?:offline|hub)(?:-|\.|$)/i.test(item.name) && pattern.test(item.name));
      if (!asset?.browser_download_url) return;
      link.href = asset.browser_download_url;
      if (key !== link.dataset.download) return;
      primary.href = link.href;
      primary.querySelector('span').textContent = '下载 ' + link.querySelector('b').textContent + ' 版';
      primary.setAttribute('aria-label', '下载 QingCode ' + link.querySelector('b').textContent + ' ' + link.querySelector('span').textContent);
    });
  });
})();
