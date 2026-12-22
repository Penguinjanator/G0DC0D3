import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { scopedPath, readBoundedFile } from './broker.mjs';

export const MAX_RENDER_FILE_BYTES = 4 * 1024 * 1024;

export const PAPER_PRESETS = Object.freeze({
  letter: Object.freeze({ paperWidth: 8.5, paperHeight: 11 }),
  a4: Object.freeze({ paperWidth: 8.27, paperHeight: 11.69 }),
  legal: Object.freeze({ paperWidth: 8.5, paperHeight: 14 }),
  slide16x9: Object.freeze({ paperWidth: 13.333, paperHeight: 7.5 }),
});

export const MARGIN_PRESETS = Object.freeze({
  default: 0.55,
  narrow: 0.3,
  none: 0,
});

const RENDER_MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
});

export function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);
}

function sanitizeHref(raw, { allowImageData = false } = {}) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '#';
  const compact = trimmed.replace(/[\x00-\x20]+/g, '');
  if (/^https?:\/\//i.test(compact) || /^mailto:/i.test(compact) || compact.startsWith('#')) {
    return trimmed;
  }
  if (allowImageData && /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(compact)) {
    return trimmed;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(compact)) {
    return '#';
  }
  if (trimmed.includes('..') || trimmed.startsWith('//')) {
    return '#';
  }
  return trimmed;
}

function renderInlineMarkdown(raw) {
  const tokens = [];
  const stash = html => {
    const idx = tokens.length;
    tokens.push(html);
    return `\x00TOK${idx}\x00`;
  };
  // 1. Stash inline code spans first so their contents are never parsed as links/emphasis
  let text = String(raw || '').replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${escapeHtml(code)}</code>`));
  // 2. Stash images ![alt](url "title") before escaping/emphasis so underscores in URLs or target="_blank" never break
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_, alt, url, title) => {
    const safeSrc = escapeHtml(sanitizeHref(url, { allowImageData: true }));
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
    return stash(`<img src="${safeSrc}" alt="${escapeHtml(alt)}"${titleAttr}>`);
  });
  // 3. Stash links [label](url "title") before escaping/emphasis
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_, label, url, title) => {
    const cleanUrl = sanitizeHref(url);
    const safeHref = escapeHtml(cleanUrl);
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
    const external = /^https?:\/\//i.test(cleanUrl) ? ' target="_blank" rel="noopener noreferrer"' : '';
    const safeLabel = escapeHtml(label).replace(/\x00TOK(\d+)\x00/g, (m) => m);
    return stash(`<a href="${safeHref}"${titleAttr}${external}>${safeLabel}</a>`);
  });
  // 4. Escape remaining raw HTML once
  text = escapeHtml(text);
  // 5. Emphasis (require non-word boundary around _ / __ so snake_case identifiers stay intact)
  text = text.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^\w])__([^_\n]+)__(?=[^\w]|$)/g, '$1<strong>$2</strong>');
  text = text.replace(/(^|[^\*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  text = text.replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, '$1<em>$2</em>');
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  // 6. Restore stashed tokens (twice in case a link label contained a code span)
  const restore = s => s.replace(/\x00TOK(\d+)\x00/g, (_, idx) => tokens[Number(idx)] || '');
  return restore(restore(text));
}

function parseTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map(cell => cell.trim());
}

function isTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  const cells = parseTableRow(trimmed);
  return cells.length > 0 && cells.every(c => /^:?-{3,}:?$/.test(c));
}

function slugifyHeading(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 64) || 'section';
}

export function markdownToBodyHtml(markdown) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block (``` without backticks in info string, or ~~~)
    const fenceMatch = line.match(/^ {0,3}(`{3,})([^`]*)$/) || line.match(/^ {0,3}(~{3,})(.*)$/);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = (fenceMatch[2] || '').trim().split(/\s+/)[0] || '';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const langBadge = lang ? `<div class="md-code-lang">${escapeHtml(lang)}</div>` : '';
      out.push(`<div class="md-code-block">${langBadge}<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre></div>`);
      continue;
    }

    // ATX Heading
    const headingMatch = line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const rawText = headingMatch[2];
      const id = slugifyHeading(rawText);
      out.push(`<h${level} id="${escapeHtml(id)}">${renderInlineMarkdown(rawText)}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line)) {
      out.push('<hr>');
      i += 1;
      continue;
    }

    // Blockquote
    if (/^ {0,3}>/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^ {0,3}>\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote>${markdownToBodyHtml(quoteLines.join('\n'))}</blockquote>`);
      continue;
    }

    // GFM Table (require matching column count so "A | B\n---" stays a paragraph + HR)
    const nextTableSep = line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]);
    const headerCells = nextTableSep ? parseTableRow(line) : null;
    const sepRowCells = nextTableSep ? parseTableRow(lines[i + 1]) : null;
    if (nextTableSep && headerCells.length > 0 && sepRowCells.length === headerCells.length && (headerCells.length === 1 || lines[i + 1].includes('|'))) {
      const headers = headerCells;
      const sepCells = sepRowCells;
      const aligns = sepCells.map(c => {
        if (c.startsWith(':') && c.endsWith(':')) return 'center';
        if (c.endsWith(':')) return 'right';
        return 'left';
      });
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(parseTableRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h, idx) => `<th style="text-align:${aligns[idx] || 'left'}">${renderInlineMarkdown(h)}</th>`).join('')}</tr></thead>`;
      const tbody = rows.length
        ? `<tbody>${rows.map(r => `<tr>${headers.map((_, idx) => `<td style="text-align:${aligns[idx] || 'left'}">${renderInlineMarkdown(r[idx] || '')}</td>`).join('')}</tr>`).join('')}</tbody>`
        : '';
      out.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Unordered or ordered list
    const ulMatch = line.match(/^ {0,3}[-*+]\s+(.*)$/);
    const olMatch = line.match(/^ {0,3}\d+\.\s+(.*)$/);
    if (ulMatch || olMatch) {
      const tag = ulMatch ? 'ul' : 'ol';
      const itemRe = ulMatch ? /^ {0,3}[-*+]\s+(.*)$/ : /^ {0,3}\d+\.\s+(.*)$/;
      const items = [];
      while (i < lines.length && itemRe.test(lines[i])) {
        const content = lines[i].match(itemRe)[1];
        const taskMatch = ulMatch ? content.match(/^\[([ xX])\]\s+(.*)$/) : null;
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === 'x';
          items.push(`<li class="md-task"><span class="md-check${checked ? ' is-checked' : ''}" aria-hidden="true">${checked ? '✓' : ''}</span><span>${renderInlineMarkdown(taskMatch[2])}</span></li>`);
        } else {
          items.push(`<li>${renderInlineMarkdown(content)}</li>`);
        }
        i += 1;
      }
      out.push(`<${tag}>${items.join('')}</${tag}>`);
      continue;
    }

    // Paragraph
    const paraLines = [];
    while (
      i < lines.length
      && lines[i].trim()
      && !/^ {0,3}(?:`{3,}|~{3,}|#{1,6}\s|>|[-*+]\s|\d+\.\s|(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$)/.test(lines[i])
      && !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length) {
      out.push(`<p>${renderInlineMarkdown(paraLines.join('\n')).replace(/\n/g, '<br>')}</p>`);
    } else {
      i += 1;
    }
  }

  return out.join('\n');
}

export function renderMarkdownToHtml(markdown, { title = 'Markdown Preview' } = {}) {
  const safeTitle = escapeHtml(title);
  const body = markdownToBodyHtml(markdown);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  :root {
    --bg: #121316;
    --paper: #181a1f;
    --text: #eceef2;
    --muted: #9ca3af;
    --line: rgba(255, 255, 255, 0.1);
    --code-bg: rgba(255, 255, 255, 0.055);
    --accent: #a78bfa;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Inter, Roboto, sans-serif;
    font-size: 15px;
    line-height: 1.65;
    -webkit-font-smoothing: antialiased;
  }
  main {
    max-width: 820px;
    margin: 0 auto;
    padding: 40px 44px 64px;
  }
  h1, h2, h3, h4, h5, h6 {
    margin: 1.55em 0 0.55em;
    line-height: 1.25;
    font-weight: 650;
    letter-spacing: -0.015em;
    color: var(--text);
    break-after: avoid;
  }
  h1 { font-size: 2rem; margin-top: 0; padding-bottom: 0.35em; border-bottom: 1px solid var(--line); }
  h2 { font-size: 1.45rem; padding-bottom: 0.25em; border-bottom: 1px solid var(--line); }
  h3 { font-size: 1.18rem; }
  p { margin: 0 0 1em; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  hr { border: 0; border-top: 1px solid var(--line); margin: 28px 0; }
  blockquote {
    margin: 0 0 1.1em;
    padding: 8px 16px;
    border-left: 3px solid var(--accent);
    background: rgba(167, 139, 250, 0.06);
    border-radius: 0 8px 8px 0;
    color: var(--muted);
  }
  blockquote p:last-child { margin-bottom: 0; }
  ul, ol { margin: 0 0 1.1em; padding-left: 1.5em; }
  li { margin: 0.28em 0; }
  li.md-task { list-style: none; margin-left: -1.4em; display: flex; align-items: baseline; gap: 8px; }
  .md-check {
    display: inline-flex; align-items: center; justify-content: center;
    width: 15px; height: 15px; flex: 0 0 15px;
    border-radius: 4px; border: 1px solid var(--line);
    font-size: 11px; font-weight: 700; color: #111;
  }
  .md-check.is-checked { background: var(--accent); border-color: var(--accent); }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.88em;
    background: var(--code-bg);
    padding: 0.14em 0.38em;
    border-radius: 5px;
  }
  .md-code-block {
    margin: 0 0 1.2em;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--paper);
    overflow: hidden;
    break-inside: avoid;
  }
  .md-code-lang {
    padding: 5px 12px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    color: var(--muted);
    border-bottom: 1px solid var(--line);
    text-transform: lowercase;
  }
  .md-code-block pre {
    margin: 0;
    padding: 14px 16px;
    overflow-x: auto;
  }
  .md-code-block pre code {
    background: transparent;
    padding: 0;
    font-size: 13px;
    line-height: 1.55;
  }
  .md-table-wrap {
    margin: 0 0 1.25em;
    overflow-x: auto;
    border: 1px solid var(--line);
    border-radius: 10px;
    break-inside: avoid;
  }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { padding: 9px 13px; border-bottom: 1px solid var(--line); }
  th { font-weight: 600; background: rgba(255, 255, 255, 0.04); }
  tr:last-child td { border-bottom: 0; }
  img { max-width: 100%; height: auto; border-radius: 8px; }
  @media print {
    :root {
      --bg: #ffffff;
      --paper: #f6f7f9;
      --text: #111318;
      --muted: #4b5563;
      --line: #e2e5ea;
      --code-bg: #f1f3f6;
      --accent: #4f46e5;
    }
    @page { margin: 0.6in; }
    body { font-size: 11.5pt; }
    main { max-width: none; padding: 0; }
    blockquote { background: #f8f9fb; }
    th { background: #f3f4f6; }
  }
</style>
</head>
<body>
<main>${body || '<p><em>(Empty document)</em></p>'}</main>
</body>
</html>`;
}

export function wrapSvgAsHtml(svg, title = 'SVG Preview') {
  const safeTitle = escapeHtml(title);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${safeTitle}</title><style>html,body{margin:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#111315;color:#e5e7eb;overflow:auto;padding:12px;box-sizing:border-box}svg{display:block;max-width:100%;max-height:100%;height:auto}svg:not([width]){width:min(94vw,100%);height:auto}@media print{html,body{background:#fff;padding:0}}</style></head><body>${svg}</body></html>`;
}

export function wrapImageAsHtml(imgUrl, title = 'Image Preview') {
  const safeTitle = escapeHtml(title);
  const safeSrc = escapeHtml(imgUrl);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${safeTitle}</title>
<style>
  html, body {
    margin: 0; width: 100%; height: 100%;
    background: #111316; color: #e5e7eb;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    overflow: auto;
  }
  .stage {
    min-height: 100%;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 20px; box-sizing: border-box; gap: 12px;
  }
  .frame {
    background-image:
      linear-gradient(45deg, rgba(255,255,255,0.04) 25%, transparent 25%),
      linear-gradient(-45deg, rgba(255,255,255,0.04) 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, rgba(255,255,255,0.04) 75%),
      linear-gradient(-45deg, transparent 75%, rgba(255,255,255,0.04) 75%);
    background-size: 20px 20px;
    background-position: 0 0, 0 10px, 10px -10px, -10px 0;
    border: 1px solid rgba(255,255,255,0.1);
    border-radius: 10px;
    padding: 8px;
    box-shadow: 0 12px 32px rgba(0,0,0,0.45);
  }
  img {
    display: block;
    max-width: calc(100vw - 56px);
    max-height: calc(100vh - 96px);
    height: auto; width: auto;
    border-radius: 6px;
    cursor: zoom-in;
  }
  body.zoom-actual img {
    max-width: none;
    max-height: none;
    cursor: zoom-out;
  }
  .meta {
    font-size: 12px;
    color: rgba(255,255,255,0.58);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
</style>
</head>
<body>
  <div class="stage">
    <div class="frame"><img id="img" src="${safeSrc}" alt="${safeTitle}"></div>
    <div class="meta" id="meta">Loading…</div>
  </div>
  <script>
    (function(){
      var img = document.getElementById('img');
      var meta = document.getElementById('meta');
      function update() {
        var mode = document.body.classList.contains('zoom-actual') ? '100%' : 'Fit';
        meta.textContent = (img.naturalWidth || 0) + ' × ' + (img.naturalHeight || 0) + ' px · ' + mode + ' (click to zoom)';
      }
      img.addEventListener('load', update);
      img.addEventListener('error', function(){ meta.textContent = 'Failed to load image.'; });
      img.addEventListener('click', function(){ document.body.classList.toggle('zoom-actual'); update(); });
      if (img.complete) {
        if (img.naturalWidth > 0) update();
        else meta.textContent = 'Failed to load image.';
      }
    })();
  </script>
</body>
</html>`;
}

export function countPdfPages(pdfBuffer) {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.byteLength < 8) return 0;
  const text = pdfBuffer.toString('latin1');
  if (!text.startsWith('%PDF-')) return 0;
  const matches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches && matches.length > 0 ? matches.length : 1;
}

export function resolvePdfOptions({ paper = 'letter', landscape = false, margins = 'default', scale = 1 } = {}) {
  const dims = PAPER_PRESETS[paper] || PAPER_PRESETS.letter;
  const margin = Object.hasOwn(MARGIN_PRESETS, margins) ? MARGIN_PRESETS[margins] : MARGIN_PRESETS.default;
  const clampedScale = Math.max(0.1, Math.min(2, Number.isFinite(Number(scale)) ? Number(scale) : 1));
  return {
    landscape: Boolean(landscape),
    displayHeaderFooter: false,
    printBackground: true,
    preferCSSPageSize: true,
    scale: clampedScale,
    paperWidth: dims.paperWidth,
    paperHeight: dims.paperHeight,
    marginTop: margin,
    marginBottom: margin,
    marginLeft: margin,
    marginRight: margin,
  };
}

/**
 * Serves a confined root directory on an ephemeral 127.0.0.1:0 loopback port
 * with strict token-scoped CSP (connect-src 'none') for offline headless Chromium rendering.
 */
export async function withEphemeralArtifactServer({ rootDir, entryRelPath }, fn) {
  const token = randomBytes(16).toString('hex');
  const cleanEntry = String(entryRelPath || '').replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
  const prefix = `/render/${token}/`;

  const server = http.createServer(async (req, res) => {
    try {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method !== 'GET' || !parsed.pathname.startsWith(prefix)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      let relPath;
      try {
        relPath = parsed.pathname.slice(prefix.length).split('/').map(decodeURIComponent).join('/');
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Malformed path');
        return;
      }
      if (!relPath || relPath.endsWith('/')) relPath = (relPath || '') + 'index.html';
      const trimmed = relPath.trim();
      const ext = path.extname(trimmed).toLowerCase();
      if (
        !trimmed
        || trimmed.startsWith('/')
        || trimmed.includes('\\')
        || trimmed.includes('\0')
        || trimmed.split('/').some(seg => seg.startsWith('.'))
        || !Object.hasOwn(RENDER_MIME_TYPES, ext)
      ) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      const resolved = await scopedPath(rootDir, trimmed, { withStat: true });
      const bytes = await readBoundedFile(resolved.target, MAX_RENDER_FILE_BYTES, 'RENDER_SIZE', { expectedIdentity: resolved.stat });
      const addr = server.address();
      const scope = `http://127.0.0.1:${addr.port}${prefix}`;
      const csp = `default-src 'none'; script-src ${scope} 'unsafe-inline' 'unsafe-eval' blob: data:; style-src ${scope} 'unsafe-inline' data:; img-src ${scope} data: blob:; font-src ${scope} data:; media-src ${scope} data: blob:; connect-src 'none'`;
      const headers = {
        'content-security-policy': csp,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      };
      if ((ext === '.md' || ext === '.markdown') && trimmed === cleanEntry) {
        const html = renderMarkdownToHtml(bytes.toString('utf8'), { title: path.basename(trimmed) });
        res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }
      if (ext === '.svg' && trimmed === cleanEntry) {
        const html = wrapSvgAsHtml(bytes.toString('utf8'), path.basename(trimmed));
        res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }
      res.writeHead(200, { ...headers, 'content-type': RENDER_MIME_TYPES[ext] });
      res.end(bytes);
    } catch (err) {
      if (!res.headersSent) {
        const status = err?.code === 'ENOENT' ? 404 : err?.code === 'PATH_DENIED' ? 403 : 400;
        res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(status === 404 ? 'Not found' : 'Access denied');
      } else {
        try { res.end(); } catch {}
      }
    }
  });

  await new Promise((resolve, reject) => {
    const onErr = err => reject(err);
    server.once('error', onErr);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onErr);
      resolve(undefined);
    });
  });

  const addr = server.address();
  const encodedEntry = cleanEntry.split('/').map(encodeURIComponent).join('/');
  const url = `http://127.0.0.1:${addr.port}${prefix}${encodedEntry}`;

  try {
    return await fn({ url, port: addr.port, token });
  } finally {
    await new Promise(resolve => {
      try { server.closeAllConnections?.(); } catch {}
      server.close(() => resolve(undefined));
    });
  }
}
