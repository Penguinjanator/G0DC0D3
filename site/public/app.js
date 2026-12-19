'use strict';

(() => {
  const REPO = 'elder-plinius/G0DC0D3';
  const RELEASES_API = `https://api.github.com/repos/${REPO}/releases/latest`;
  const RELEASES_URL = `https://github.com/${REPO}/releases`;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  // Theme toggle
  const html = document.documentElement;
  const themeBtn = $('#theme-toggle');
  const themeIcon = $('#theme-icon');
  function applyTheme(theme) {
    const next = theme === 'light' ? 'light' : 'dark';
    html.setAttribute('data-theme', next);
    if (themeIcon) themeIcon.textContent = next === 'light' ? '☾' : '☀';
    try { localStorage.setItem('godcode.site.theme', next); } catch {}
  }
  try {
    const saved = localStorage.getItem('godcode.site.theme');
    if (saved === 'light' || saved === 'dark') applyTheme(saved);
  } catch {}
  themeBtn?.addEventListener('click', () => {
    applyTheme(html.getAttribute('data-theme') === 'light' ? 'dark' : 'light');
  });

  // 5-view interactive showcase switcher
  const SHOTS = {
    dark: {
      src: './assets/godmode-dark.png?v=731cef30',
      alt: 'Obsidian home with Obliteratus Kimi, Tokyo weather, world clocks and the Moon tracker',
      bar: 'GODMODƎ · Obsidian',
      title: 'Make it yours.',
      desc: 'Choose your model, permissions and memory for each chat. Pin a world clock or an offline Moon tracker above the composer.',
      pills: ['Home widgets', 'Smart Router']
    },
    light: {
      src: './assets/godcode-light.png?v=4b88ea59',
      alt: 'Godmode home in the light Bone theme with a blank composer',
      bar: 'GODMODƎ · Bone',
      title: 'Start with a blank page.',
      desc: 'Keep the workspace quiet. Open a project when you want the agent to work with your files.',
      pills: ['Light theme', 'Project tools']
    },
    conclave: {
      src: './assets/godmode-conclave.png',
      alt: 'Conclave with four agents collaborating on one task',
      bar: 'GODMODƎ · Conclave',
      title: 'Bring in a second opinion.',
      desc: 'Assign a model to each role, follow individual conversations and steer the work as it happens.',
      pills: ['Pair Review', 'Independent Audit']
    },
    local: {
      src: './assets/godmode-local-hf.png',
      alt: 'Local model servers and Hugging Face GGUF downloads in Settings',
      bar: 'GODMODƎ · Local models',
      title: 'Run a model on your machine.',
      desc: 'Connect a local server like Ollama or LM Studio, or download a GGUF from Hugging Face for the built-in engine.',
      pills: ['Local servers', 'GGUF']
    },
    lab: {
      src: './assets/godmode-system-lab.png',
      alt: 'System Lab prompt editor and request inspector',
      bar: 'GODMODƎ · System Lab',
      title: 'Look inside a request.',
      desc: 'Review the instructions and tools your model receives. Compare attempts when a provider retries.',
      pills: ['Prompt editor', 'Wire inspector']
    }
  };

  let swapToken = 0;
  function selectShot(key, { focusTab = false } = {}) {
    const shot = SHOTS[key];
    if (!shot) return;
    $$('.showcase-tab').forEach(btn => {
      const active = btn.dataset.shot === key;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
      if (active && focusTab) btn.focus();
    });
    $('#workspace-preview').setAttribute('aria-labelledby', 'view-' + key);
    const img = $('#showcase-img');
    const bar = $('#showcase-bar');
    const cap = $('#showcase-caption');
    const pills = $('#showcase-pills');
    if (bar) bar.textContent = shot.bar;
    if (img) {
      const tok = ++swapToken;
      img.classList.add('is-swapping');
      const done = () => { if (tok === swapToken) img.classList.remove('is-swapping'); };
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', done, { once: true });
      img.src = shot.src;
      img.alt = shot.alt;
      if (img.complete) done();
    }
    if (cap) {
      cap.textContent = '';
      const strong = document.createElement('strong');
      strong.textContent = shot.title;
      cap.append(strong, ' ' + shot.desc);
    }
    if (pills) {
      pills.textContent = '';
      for (const text of shot.pills || []) {
        const span = document.createElement('span');
        span.textContent = text;
        pills.append(span);
      }
    }
  }

  const showcaseTabs = $$('.showcase-tab');
  showcaseTabs.forEach((btn, idx) => {
    btn.tabIndex = btn.classList.contains('active') ? 0 : -1;
    btn.addEventListener('click', () => selectShot(btn.dataset.shot));
    btn.addEventListener('keydown', (e) => {
      if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      let nextIdx = idx;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % showcaseTabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + showcaseTabs.length) % showcaseTabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = showcaseTabs.length - 1;
      const nextBtn = showcaseTabs[nextIdx];
      if (nextBtn) selectShot(nextBtn.dataset.shot, { focusTab: true });
    });
  });

  // Copy buttons
  $$('[data-copy-target]').forEach(btn => {
    btn.dataset.origLabel = btn.textContent;
    let copyTimer = null;
    btn.addEventListener('click', async () => {
      const target = document.getElementById(btn.dataset.copyTarget);
      if (!target) return;
      const original = btn.dataset.origLabel || 'Copy';
      try {
        await navigator.clipboard.writeText(target.textContent.trim());
        btn.textContent = 'Copied ✓';
      } catch {
        btn.textContent = 'Select text';
      }
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { btn.textContent = original; }, 1600);
    });
  });

  // MacIntel is also reported on Apple Silicon. Offer both when the chip is unknown.
  function platform() {
    const ua = [navigator.userAgent, navigator.platform].join(' ');
    if (/Android|Mobile|iPhone|iPad|CrOS/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return {};
    const arm = /aarch64|arm64/i.test(ua);
    const x64 = /x86_64|x64|Win64|amd64/i.test(ua);
    if (/Macintosh|MacIntel|Mac OS X/i.test(ua)) return { card: 'macos', label: 'macOS', key: arm ? 'macos-arm64' : null };
    if (/Windows|Win32/i.test(ua) && x64 && !arm) return { card: 'windows', label: 'Windows', key: 'windows-x64' };
    if (/Linux/i.test(ua) && (arm || x64)) return { card: 'linux-tar', label: 'Linux', key: arm ? 'linux-tar-arm64' : 'linux-tar-x64' };
    return {};
  }

  function showVerification(key, name) {
    const command = key.startsWith('windows') ? 'Get-FileHash -Algorithm SHA256' :
      key.startsWith('macos') ? 'shasum -a 256' : 'sha256sum';
    $('#verify-sha-cmd').textContent = command + ' ' + name;
    $('#verify-attest-cmd').textContent = 'gh attestation verify ' + name + ' --repo ' + REPO;
  }

  async function hydrateLatestRelease() {
    const response = await fetch(RELEASES_API, { headers: { accept: 'application/vnd.github+json' } });
    if (!response.ok) return;
    const { tag_name: tag, assets, draft, prerelease } = await response.json();
    if (draft || prerelease || typeof tag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(tag) || !Array.isArray(assets)) return;

    const version = tag.slice(1);
    const files = {
      'macos-arm64': 'G0DM0D3-' + version + '-macos-arm64.dmg',
      'macos-x64': 'G0DM0D3-' + version + '-macos-x64.dmg',
      'windows-x64': 'G0DM0D3-' + version + '-windows-x64.zip',
      'linux-deb-x64': 'g0dm0d3_' + version + '_amd64.deb',
      'linux-deb-arm64': 'g0dm0d3_' + version + '_arm64.deb',
      'linux-tar-x64': 'g0dm0d3-' + version + '-linux-x64.tar.gz',
      'linux-tar-arm64': 'g0dm0d3-' + version + '-linux-arm64.tar.gz',
      checksums: 'SHA256SUMS.txt'
    };
    const detected = platform();
    const select = $('#verify-file');
    $('#release-badge-text').textContent = tag + ' · Open source · No telemetry';
    $('#releases-page-link').href = RELEASES_URL + '/tag/' + tag;
    $('#releases-page-link').textContent = 'Release ' + tag + ' on GitHub ↗';
    for (const [key, name] of Object.entries(files)) {
      const url = RELEASES_URL + '/download/' + tag + '/' + name;
      const asset = assets.find(a => a?.name === name && a.browser_download_url === url);
      if (!asset) continue;
      if (key === 'checksums') {
        $('#checksums-link').href = url;
        continue;
      }
      const link = $('[data-asset="' + key + '"]');
      link.href = url;
      const size = Number.isFinite(asset.size) && asset.size > 0 ? (asset.size / 1048576).toFixed(1) + ' MiB' : '';
      $('[data-size="' + key + '"]').textContent = size;
      select.add(new Option(name, key));
      const selectFile = () => {
        select.value = key;
        showVerification(key, name);
      };
      link.addEventListener('click', selectFile);
      if (key === detected.key) {
        select.value = key;
        const primary = $('#primary-download-btn');
        primary.href = url;
        primary.addEventListener('click', selectFile);
        $('#primary-download-label').textContent = 'Download for ' + detected.label;
        $('#primary-download-sub').textContent = [tag, key.endsWith('arm64') ? 'ARM64' : 'x64', size].filter(Boolean).join(' · ');
      }
      if (typeof asset.digest === 'string' && /^sha256:[a-f0-9]{64}$/i.test(asset.digest)) {
        const row = document.createElement('div');
        row.className = 'digest-row';
        const hash = document.createElement('span');
        hash.className = 'digest-hash';
        hash.textContent = asset.digest.slice(7);
        row.append(name, hash);
        $('#digest-list').append(row);
        $('#digest-wrap').hidden = false;
      }
    }
    if (!select.length) return;
    $('#download-note').textContent = select.length === 7 ? 'Choose your platform' : 'See GitHub for missing files';
    if (detected.card && (!detected.key || select.value === detected.key)) $('.dl-card[data-platform="' + detected.card + '"]').classList.add('is-recommended');
    select.parentElement.hidden = false;
    $$('[data-copy-target^="verify-"]').forEach(btn => { btn.hidden = false; });
    select.addEventListener('change', () => showVerification(select.value, files[select.value]));
    showVerification(select.value, files[select.value]);
  }

  // The static links still lead to GitHub when its API is unavailable.
  hydrateLatestRelease().catch(() => {
    $('#download-note').textContent = 'Open GitHub to choose your download';
  });
})();
