import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scopedPath, readBoundedFile } from './broker.mjs';
import { resolveTaskTargetRoot } from './workspace-grants.mjs';
import { networkLocked } from './privacy.mjs';
import { injectIntoHtmlHead } from './html-utils.mjs';
import { renderMarkdownToHtml, wrapSvgAsHtml, wrapImageAsHtml } from './artifact-render.mjs';

const MAX_SESSIONS = 32;
const MAX_BUNDLE_FILES = 256;
const SESSION_TTL_MS = 60 * 60 * 1000;
const MAX_PREVIEW_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PREVIEW_PDF_BYTES = 50 * 1024 * 1024;
const MAX_SNIPPET_BYTES = 2 * 1024 * 1024;
// JSON escaping can take six bytes per input byte. Enforce decoded sizes below.
export const MAX_PREVIEW_REQUEST_BYTES = MAX_PREVIEW_FILE_BYTES * 6 + 64 * 1024;

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.pdf': 'application/pdf',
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
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm'
});

const PREVIEW_ENTRY_RE = /\.(?:html?|svg|md|markdown|pdf|png|jpe?g|gif|webp)$/i;
const IMAGE_ENTRY_RE = /\.(?:png|jpe?g|gif|webp)$/i;
const MARKDOWN_ENTRY_RE = /\.(?:md|markdown)$/i;

export function classifyPreviewMediaKind(entryName = '') {
  const ext = path.extname(String(entryName || '')).toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (ext === '.svg') return 'svg';
  if (IMAGE_ENTRY_RE.test(ext)) return 'image';
  return 'html';
}

// Let local JS handle form events, but forbid native submissions, downloads and dialogs.
export const PREVIEW_CSP = "sandbox allow-scripts allow-pointer-lock allow-forms; form-action 'none'; default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'self' 'unsafe-inline' data:; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'none'; frame-ancestors 'self'";

export function buildPreviewCsp(token, host = null, { localOnly = false } = {}) {
  const cleanHost = typeof host === 'string' && /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i.test(host.trim()) ? host.trim() : '';
  const cleanToken = typeof token === 'string' && /^[a-f0-9]{16,64}$/i.test(token) ? token : '';
  if (!cleanHost || !cleanToken) return PREVIEW_CSP;
  // Sandboxed preview iframes intentionally omit allow-same-origin, giving an opaque (null) origin where
  // CSP 'self' never matches sibling assets. Scoping explicitly to this preview session path lets
  // multi-file HTML/CSS/JS/JSON/image bundles load while keeping APIs, other tokens, and fetch/XHR blocked.
  // When Local-Only airgap is off, allow https: static assets/CDNs (Tailwind, Chart.js, KaTeX, fonts)
  // so generated HTML artifacts render reliably instead of blank white.
  const scope = `http://${cleanHost}/preview/${cleanToken}/`;
  const ext = localOnly ? '' : ' https:';
  return `sandbox allow-scripts allow-pointer-lock allow-forms; form-action 'none'; default-src 'none'; script-src ${scope}${ext} 'unsafe-inline' 'unsafe-eval' blob: data:; style-src ${scope}${ext} 'unsafe-inline' data:; img-src ${scope}${ext} data: blob:; font-src ${scope}${ext} data:; media-src ${scope}${ext} data: blob:; connect-src ${scope} data: blob:; frame-ancestors 'self'`;
}

function buildConsoleBridge(token) {
  const safeToken = JSON.stringify(String(token)).replace(/</g, '\\u003c');
  return `<script>(function(){var T=${safeToken};`
    + `function handlesNativeClose(d){return d instanceof HTMLDialogElement&&d.open&&(d.closedBy===undefined?d.matches(':modal'):d.closedBy!=='none');}`
    + `var pendingEsc;function onShadowCancel(e){if(pendingEsc&&e.isTrusted&&e.target instanceof HTMLDialogElement)pendingEsc.handled=true;}`
    + `if(typeof Element!=='undefined'&&Element.prototype.attachShadow){Element.prototype.attachShadow=new Proxy(Element.prototype.attachShadow,{apply:function(fn,host,args){var r=Reflect.apply(fn,host,args);try{r.addEventListener('cancel',onShadowCancel,true);}catch(_){}return r;}});}`
    + `window.addEventListener('keydown',function(e){if(e.key!=='Escape'||!e.isTrusted||e.isComposing)return;if(e.composedPath().some(handlesNativeClose)||Array.prototype.some.call(document.querySelectorAll('dialog[open]'),handlesNativeClose))return;var esc={handled:false};pendingEsc=esc;setTimeout(function(){if(pendingEsc===esc)pendingEsc=undefined;if(!e.defaultPrevented&&!esc.handled){try{window.parent.postMessage({type:'g0d-preview-escape',token:T},'*');}catch(_){}}},0);},true);`
    + `function send(lvl,msg){try{window.parent.postMessage({type:'g0d-preview-console',token:T,level:lvl,message:String(msg||'').slice(0,1000)},'*');}catch(e){}}function mkStore(){var m=Object.create(null);return{get length(){return Object.keys(m).length;},key:function(i){return Object.keys(m)[i]||null;},getItem:function(k){return Object.prototype.hasOwnProperty.call(m,String(k))?m[String(k)]:null;},setItem:function(k,v){m[String(k)]=String(v);},removeItem:function(k){delete m[String(k)];},clear:function(){m=Object.create(null);}};}['localStorage','sessionStorage'].forEach(function(n){try{void window[n];}catch(_){try{Object.defineProperty(window,n,{value:mkStore(),configurable:true});}catch(__){}}});window.addEventListener('error',function(e){if(e&&e.target&&e.target!==window&&(e.target.tagName==='SCRIPT'||e.target.tagName==='LINK')){send('warn','Blocked or missing resource: '+(e.target.src||e.target.href||'unknown'));return;}send('error',(e.message||'Script error')+(e.lineno?' (line '+e.lineno+')':''));},true);window.addEventListener('unhandledrejection',function(e){send('error','Unhandled rejection: '+(e.reason&&e.reason.message?e.reason.message:String(e.reason)));});var oe=console.error,ow=console.warn;console.error=function(){send('error',Array.prototype.map.call(arguments,String).join(' '));return oe.apply(console,arguments);};console.warn=function(){send('warn',Array.prototype.map.call(arguments,String).join(' '));return ow.apply(console,arguments);};`
    + `var inspOn=false,box=null,lbl=null,curEl=null;`
    + `function cssEsc(s){return String(s||'').replace(/[^a-zA-Z0-9_-]/g,function(c){return '\\\\'+c;});}`
    + `function selFor(el){if(!el||el.nodeType!==1)return '';if(el.id)return '#'+cssEsc(el.id);var parts=[],n=el;while(n&&n.nodeType===1&&n!==document.documentElement&&parts.length<4){var p=n.tagName.toLowerCase();var cls=(typeof n.className==='string'?n.className:'').trim().split(/\\s+/).filter(function(c){return c&&!/^__g0d/.test(c);}).slice(0,2);if(cls.length)p+='.'+cls.map(cssEsc).join('.');else if(n.parentElement){var sibs=Array.prototype.filter.call(n.parentElement.children,function(c){return c.tagName===n.tagName;});if(sibs.length>1)p+=':nth-of-type('+(sibs.indexOf(n)+1)+')';}parts.unshift(p);if(n.id){parts[0]='#'+cssEsc(n.id);break;}n=n.parentElement;}return parts.join(' > ');}`
    + `function ensureOv(){if(!box){box=document.createElement('div');box.id='__g0d_inspect_box';box.style.cssText='position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #b49cff;background:rgba(180,156,255,.16);border-radius:3px;box-sizing:border-box;display:none;transition:all 40ms ease-out;';document.documentElement.appendChild(box);}if(!lbl){lbl=document.createElement('div');lbl.id='__g0d_inspect_lbl';lbl.style.cssText='position:fixed;pointer-events:none;z-index:2147483647;background:#181622;color:#f4f1ff;border:1px solid #b49cff;border-radius:5px;padding:2px 7px;font:600 11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;max-width:300px;overflow:hidden;text-overflow:ellipsis;box-shadow:0 4px 12px rgba(0,0,0,.45);display:none;';document.documentElement.appendChild(lbl);}}`
    + `function hideOv(){if(box)box.style.display='none';if(lbl)lbl.style.display='none';curEl=null;}`
    + `function setInspect(on){inspOn=Boolean(on);document.documentElement.style.cursor=inspOn?'crosshair':'';if(!inspOn)hideOv();else ensureOv();}`
    + `function isOv(t){return t===box||t===lbl;}`
    + `document.addEventListener('mousemove',function(e){if(!inspOn)return;var t=document.elementFromPoint(e.clientX,e.clientY);if(!t||isOv(t)||t===document.documentElement){hideOv();return;}curEl=t;ensureOv();var r=t.getBoundingClientRect();box.style.display='block';box.style.left=r.left+'px';box.style.top=r.top+'px';box.style.width=Math.max(2,r.width)+'px';box.style.height=Math.max(2,r.height)+'px';var tag=t.tagName.toLowerCase();var idPart=t.id?'#'+t.id:'';var clsPart=(typeof t.className==='string'&&t.className.trim())?'.'+t.className.trim().split(/\\s+/).slice(0,2).join('.'):'';lbl.textContent=tag+idPart+clsPart+' · '+Math.round(r.width)+'×'+Math.round(r.height);lbl.style.display='block';var top=r.top>26?r.top-24:Math.min(window.innerHeight-24,r.bottom+6);lbl.style.left=Math.max(4,Math.min(window.innerWidth-220,r.left))+'px';lbl.style.top=Math.max(4,top)+'px';},true);`
    + `document.addEventListener('click',function(e){if(!inspOn)return;e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();var t=curEl||e.target;setInspect(false);if(!t||isOv(t))return;var r=t.getBoundingClientRect();var cs=window.getComputedStyle(t);var openTag=(t.outerHTML||'').replace(/\\s+/g,' ').slice(0,180);var gt=openTag.indexOf('>');if(gt>0&&gt<160)openTag=openTag.slice(0,gt+1);try{window.parent.postMessage({type:'g0d-preview-picked',token:T,element:{selector:selFor(t),tag:t.tagName.toLowerCase(),id:t.id||'',classes:(typeof t.className==='string'?t.className.trim():'').slice(0,120),text:(t.innerText||t.getAttribute('aria-label')||t.getAttribute('placeholder')||'').replace(/\\s+/g,' ').trim().slice(0,100),rect:{x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height)},styles:{color:cs.color,background:cs.backgroundColor,fontSize:cs.fontSize,display:cs.display,padding:cs.padding},openTag:openTag}},'*');}catch(_){}},true);`
    + `document.addEventListener('keydown',function(e){if(inspOn&&e.key==='Escape'){e.preventDefault();setInspect(false);try{window.parent.postMessage({type:'g0d-preview-inspect-cancel',token:T},'*');}catch(_){}}},true);`
    + `window.addEventListener('message',function(e){var d=e&&e.data;if(!d||d.token!==T)return;if(d.type==='g0d-preview-inspect-mode')setInspect(d.enabled);});`
    + `var fitT=0;function autoFit(){try{var de=document.documentElement,b=document.body;if(!de||!b)return;de.style.zoom='';var canvases=b.querySelectorAll('canvas');for(var ci=0;ci<canvases.length;ci++){var cr=canvases[ci].getBoundingClientRect();if(cr.width>=200&&cr.height>=150)return;}var vw=window.innerWidth||de.clientWidth;if(!vw||vw<120)return;var sw=Math.max(de.scrollWidth,b.scrollWidth||0);var nodes=b.querySelectorAll('main,section,article,div,table,svg,pre');for(var i=0;i<nodes.length&&i<60;i++){var c=nodes[i];if(c&&c.id!=='__g0d_inspect_box'&&c.id!=='__g0d_inspect_lbl'){var cs=window.getComputedStyle(c);if(cs.display==='none'||cs.visibility==='hidden')continue;var r=c.getBoundingClientRect();var cw=Math.max(c.scrollWidth||0,Math.ceil(r.width||0),Math.ceil(r.right||0));if(cw>sw)sw=cw;}}if(sw>vw+8){de.style.zoom=String(Math.max(0.4,Math.min(1,(vw-2)/sw)));}}catch(_){}}function schedFit(){clearTimeout(fitT);fitT=setTimeout(autoFit,60);}if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',schedFit);}else{schedFit();}window.addEventListener('load',schedFit);window.addEventListener('resize',schedFit);`
    + `})();</script>`;
}

export function injectPreviewBridge(html, token) {
  return injectIntoHtmlHead(html, buildConsoleBridge(token));
}

/**
 * Rewrite root-relative asset URLs (`href="/static/styles.css"`, `src="/app.js"`)
 * inside static HTML previews so they resolve under `/preview/<token>/...` instead
 * of 404ing against G0DM0D3's own server root.
 */
async function rewriteRootRelativePreviewAssets(html, token, entryRelPath, existsFn) {
  const raw = String(html || '');
  if (!raw || !token) return raw;
  const dirParts = path.posix.dirname(String(entryRelPath || '').replace(/\\/g, '/')).split('/').filter(p => p && p !== '.');
  // Candidate base prefixes from deepest directory up to workspace root
  const prefixes = [];
  for (let i = dirParts.length; i >= 0; i--) {
    prefixes.push(dirParts.slice(0, i).join('/'));
  }
  const attrRe = /(\b(?:href|src|poster)\s*=\s*)(["'])(\/(?!\/|preview\/|api\/)[^"'#\s>]+)(\2)/gi;
  const matches = [...raw.matchAll(attrRe)];
  if (!matches.length) return raw;
  const resolvedMap = new Map();
  for (const m of matches) {
    const origUrl = m[3];
    if (resolvedMap.has(origUrl)) continue;
    const qIdx = origUrl.indexOf('?');
    const cleanPath = (qIdx >= 0 ? origUrl.slice(0, qIdx) : origUrl).replace(/^\/+/, '');
    const suffix = qIdx >= 0 ? origUrl.slice(qIdx) : '';
    if (!cleanPath || cleanPath.includes('..')) { resolvedMap.set(origUrl, null); continue; }
    let hit = null;
    for (const pref of prefixes) {
      const candidate = pref ? `${pref}/${cleanPath}` : cleanPath;
      if (await existsFn(candidate)) { hit = candidate; break; }
    }
    resolvedMap.set(origUrl, hit ? `/preview/${token}/${hit.split('/').map(encodeURIComponent).join('/')}${suffix}` : null);
  }
  return raw.replace(attrRe, (full, head, quote, origUrl, tail) => {
    const mapped = resolvedMap.get(origUrl);
    return mapped ? `${head}${quote}${mapped}${tail}` : full;
  });
}

export function createPreviewRegistry(runtime) {
  const sessions = new Map();

  function remember(token, record) {
    const now = Date.now();
    for (const [k, v] of [...sessions.entries()]) {
      if (now - (v.lastAccessAt || v.createdAt || 0) > SESSION_TTL_MS) sessions.delete(k);
    }
    sessions.set(token, { ...record, lastAccessAt: now });
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
    }
  }

  function revokeTask(taskId) {
    if (!taskId) return;
    for (const [k, v] of [...sessions.entries()]) {
      if (v.taskId === taskId) sessions.delete(k);
    }
  }

  async function createSession({ taskId, entry, html, files, name } = {}) {
    const token = randomBytes(16).toString('hex');
    if (taskId) {
      const task = runtime.getTask(String(taskId));
      const snap = await runtime.snapshotTask(task.id);
      const htmlFiles = snap.files.map(f => f.path).filter(p => /\.(?:html?|svg)$/i.test(p));
      let rawEntry = typeof entry === 'string' && entry.trim() ? entry.trim() : '';
      let entryFragment = '';
      const hashIdx = rawEntry.indexOf('#');
      if (hashIdx > 0) {
        const frag = rawEntry.slice(hashIdx + 1).replace(/[^A-Za-z0-9=&._-]/g, '');
        if (frag) entryFragment = `#${frag}`;
        rawEntry = rawEntry.slice(0, hashIdx);
      }
      let chosen = rawEntry;
      if (!chosen) {
        chosen = htmlFiles.find(p => /^index\.html?$/i.test(p))
          || htmlFiles.find(p => /\/index\.html?$/i.test(p))
          || htmlFiles[0]
          || '';
      }
      if (!chosen) throw Object.assign(new Error('No HTML or SVG file found in this workspace to preview.'), { status: 400, code: 'NO_PREVIEW_ENTRY' });
      let targetScope = await resolveTaskTargetRoot(task, chosen, { writing: false, dataDir: runtime.store?.dataDir });
      let cleanRel = targetScope.relPath.replace(/^(?:\.\/|\/)+/, '');
      if (!cleanRel || !PREVIEW_ENTRY_RE.test(cleanRel) || cleanRel.split('/').some(seg => seg.startsWith('.'))) {
        throw Object.assign(new Error('Workspace preview entry must be a non-hidden HTML, SVG, Markdown, PDF, or image file.'), { status: 400, code: 'INVALID_PREVIEW_ENTRY' });
      }
      let resolvedPath = null;
      let fileExists = false;
      try {
        resolvedPath = await scopedPath(targetScope.root, cleanRel);
        fileExists = (await fs.stat(resolvedPath)).isFile();
      } catch { fileExists = false; }
      if (!fileExists && !targetScope.isArtifacts && !targetScope.isExtra) {
        const artCandidate = `@artifacts/${cleanRel.replace(/^artifacts\//, '')}`;
        try {
          const artScope = await resolveTaskTargetRoot(task, artCandidate, { writing: false, dataDir: runtime.store?.dataDir });
          const artClean = artScope.relPath.replace(/^(?:\.\/|\/)+/, '');
          const artResolved = await scopedPath(artScope.root, artClean);
          if ((await fs.stat(artResolved)).isFile()) {
            targetScope = artScope;
            cleanRel = artClean;
            resolvedPath = artResolved;
            fileExists = true;
          }
        } catch {}
      }
      if (!fileExists) {
        throw Object.assign(new Error(`Preview file not found: ${chosen}`), { status: 404, code: 'PREVIEW_NOT_FOUND' });
      }
      const extraAlias = targetScope.isExtra ? targetScope.grant.alias : null;
      const isArtifacts = Boolean(targetScope.isArtifacts);
      const mediaKind = classifyPreviewMediaKind(cleanRel);
      remember(token, { kind: 'workspace', mediaKind, taskId: task.id, workspace: targetScope.root, extraAlias, isArtifacts, entry: cleanRel, createdAt: Date.now() });
      const encodedPath = cleanRel.split('/').map(encodeURIComponent).join('/');
      const entryLabel = isArtifacts ? `@artifacts/${cleanRel}` : (extraAlias ? `@extra/${extraAlias}/${cleanRel}` : cleanRel);
      return { token, url: `/preview/${token}/${encodedPath}${entryFragment}`, entry: entryLabel, kind: 'workspace', mediaKind };
    }
    if (files && typeof files === 'object' && !Array.isArray(files)) {
      const map = new Map();
      let totalBytes = 0;
      // Never return a successful preview with silently missing dependencies.
      if (Object.keys(files).length > MAX_BUNDLE_FILES) {
        throw Object.assign(new Error(`Preview bundles support up to ${MAX_BUNDLE_FILES} files.`), { status: 413, code: 'PREVIEW_TOO_LARGE' });
      }
      for (const [rawKey, rawVal] of Object.entries(files)) {
        if (typeof rawVal !== 'string') continue;
        const cleanKey = String(rawKey || '').replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
        if (!cleanKey || cleanKey.includes('..') || cleanKey.startsWith('.git') || cleanKey.startsWith('.g0dc0d3') || /[\x00-\x1f\x7f]/.test(cleanKey)) continue;
        if (Buffer.byteLength(cleanKey) > 4096) {
          throw Object.assign(new Error('Preview filename is too long.'), { status: 413, code: 'PREVIEW_TOO_LARGE' });
        }
        const size = Buffer.byteLength(rawVal);
        totalBytes += size;
        if (totalBytes > MAX_PREVIEW_FILE_BYTES) {
          throw Object.assign(new Error('Preview bundle exceeds 4 MiB limit.'), { status: 413, code: 'PREVIEW_TOO_LARGE' });
        }
        map.set(cleanKey, rawVal);
      }
      if (!map.size) {
        throw Object.assign(new Error('Provide at least one file in the preview bundle.'), { status: 400, code: 'INVALID_PREVIEW' });
      }
      const keys = [...map.keys()];
      const cleanEntry = typeof entry === 'string' ? entry.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '') : '';
      const chosen = (cleanEntry && map.has(cleanEntry))
        ? cleanEntry
        : (keys.find(k => /^index\.html?$/i.test(k)) || keys.find(k => /\.(?:html?|svg|md|markdown)$/i.test(k)) || keys[0]);
      const mediaKind = classifyPreviewMediaKind(chosen);
      remember(token, { kind: 'bundle', mediaKind, files: map, entry: chosen, createdAt: Date.now() });
      const encodedPath = chosen.split('/').map(encodeURIComponent).join('/');
      return { token, url: `/preview/${token}/${encodedPath}`, entry: chosen, files: keys, kind: 'bundle', mediaKind };
    }
    if (typeof html !== 'string' || !html.trim()) {
      throw Object.assign(new Error('Provide html content, files bundle, or a taskId to preview.'), { status: 400, code: 'INVALID_PREVIEW' });
    }
    if (Buffer.byteLength(html) > MAX_SNIPPET_BYTES) {
      throw Object.assign(new Error('Preview HTML exceeds 2 MiB limit.'), { status: 413, code: 'PREVIEW_TOO_LARGE' });
    }
    const cleanName = typeof name === 'string' && name.trim() ? name.trim().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) : 'preview.html';
    const isSvg = /\.svg$/i.test(cleanName) || /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(html);
    const isMd = !isSvg && MARKDOWN_ENTRY_RE.test(cleanName);
    const mediaKind = isSvg ? 'svg' : (isMd ? 'markdown' : 'html');
    const bodyHtml = isSvg ? wrapSvgAsHtml(html, cleanName) : (isMd ? renderMarkdownToHtml(html, { title: cleanName }) : html);
    remember(token, { kind: 'snippet', mediaKind, html: bodyHtml, name: cleanName, entry: cleanName, createdAt: Date.now() });
    return { token, url: `/preview/${token}/${encodeURIComponent(cleanName)}`, entry: cleanName, kind: 'snippet', mediaKind };
  }

  function getSessionMeta(token) {
    const record = sessions.get(token);
    if (!record || Date.now() - (record.lastAccessAt || record.createdAt || 0) > SESSION_TTL_MS) {
      if (record) sessions.delete(token);
      return null;
    }
    const entry = record.entry || record.name || 'preview.html';
    const encodedPath = entry.split('/').map(encodeURIComponent).join('/');
    return {
      token,
      kind: record.kind,
      mediaKind: record.mediaKind || classifyPreviewMediaKind(entry),
      taskId: record.taskId || null,
      entry,
      url: `/preview/${token}/${encodedPath}`,
    };
  }

  async function serve(token, rawRelPath, res, host = null, searchParams = null) {
    const record = sessions.get(token);
    const now = Date.now();
    if (!record || now - (record.lastAccessAt || record.createdAt || 0) > SESSION_TTL_MS) {
      if (record) sessions.delete(token);
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('Preview session expired or not found.');
      return;
    }
    // LRU touch so actively viewed previews are never evicted by snippet previews.
    sessions.delete(token);
    record.lastAccessAt = now;
    sessions.set(token, record);
    const privacy = runtime.getPrivacy?.()?.settings;
    // Browser-loaded assets bypass the HTTP broker. Do not grant blanket HTTPS
    // access when the owner restricts outbound hosts or requires private routing.
    const localOnly = !privacy || networkLocked(privacy) || privacy.strictZdr || privacy.scopeAllow?.length > 0 || privacy.scopeDeny?.length > 0;
    const commonHeaders = {
      'content-security-policy': buildPreviewCsp(token, host, { localOnly }),
      'x-frame-options': 'SAMEORIGIN',
      'cross-origin-resource-policy': 'cross-origin',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*'
    };
    if (record.kind === 'snippet') {
      const injected = injectPreviewBridge(record.html, token);
      res.writeHead(200, { ...commonHeaders, 'content-type': 'text/html; charset=utf-8' });
      res.end(injected);
      return;
    }
    if (record.kind === 'bundle') {
      let relPath;
      try {
        relPath = rawRelPath ? rawRelPath.split('/').map(decodeURIComponent).join('/').replace(/^\/+/, '') : record.entry;
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Malformed preview path.');
        return;
      }
      if (!relPath) relPath = record.entry;
      else if (relPath.endsWith('/')) relPath = relPath + 'index.html';
      const content = record.files.get(relPath) ?? record.files.get(relPath.replace(/^\.\//, ''));
      if (content === undefined) {
        res.writeHead(404, { ...commonHeaders, 'content-type': 'text/plain; charset=utf-8' });
        res.end('File not found in preview bundle.');
        return;
      }
      const ext = path.extname(relPath).toLowerCase();
      if (ext === '.html' || ext === '.htm') {
        const rewritten = await rewriteRootRelativePreviewAssets(content, token, relPath, async cand => record.files.has(cand));
        res.writeHead(200, { ...commonHeaders, 'content-type': 'text/html; charset=utf-8' });
        res.end(injectPreviewBridge(rewritten, token));
        return;
      }
      if (ext === '.svg' && relPath === record.entry) {
        res.writeHead(200, { ...commonHeaders, 'content-type': 'text/html; charset=utf-8' });
        res.end(injectPreviewBridge(wrapSvgAsHtml(content, relPath), token));
        return;
      }
      if ((ext === '.md' || ext === '.markdown') && relPath === record.entry) {
        res.writeHead(200, { ...commonHeaders, 'content-type': 'text/html; charset=utf-8' });
        res.end(injectPreviewBridge(renderMarkdownToHtml(content, { title: path.basename(relPath) }), token));
        return;
      }
      const mime = MIME_TYPES[ext] || 'text/plain; charset=utf-8';
      res.writeHead(200, { ...commonHeaders, 'content-type': mime });
      res.end(content);
      return;
    }
    // Workspace preview: verify backing task still exists (revokes automatically on purgeTask/Burn Bag).
    let liveTask;
    try {
      liveTask = runtime.getTask(record.taskId);
    } catch {
      sessions.delete(token);
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('Preview session expired or task removed.');
      return;
    }
    const activeWorkspace = liveTask?.workspace || record.workspace;
    let relPath;
    try {
      relPath = rawRelPath ? rawRelPath.split('/').map(decodeURIComponent).join('/') : record.entry;
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Malformed preview path.');
      return;
    }
    if (!relPath || relPath.endsWith('/')) relPath = (relPath || '') + 'index.html';
    const ext = path.extname(relPath).toLowerCase();
    const trimmedRel = relPath.trim();
    if (
      !trimmedRel
      || trimmedRel.startsWith('/')
      || trimmedRel === '~' || trimmedRel.startsWith('~/')
      || trimmedRel === '@extra' || trimmedRel.startsWith('@extra/')
      || trimmedRel === '@artifacts' || trimmedRel.startsWith('@artifacts/')
      || trimmedRel.includes('\\') || trimmedRel.includes('\0')
      || trimmedRel.split('/').some(seg => seg.startsWith('.'))
      || !Object.hasOwn(MIME_TYPES, ext)
    ) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('File type or hidden path is not permitted in workspace preview.');
      return;
    }
    let target;
    try {
      const readFileSafe = async () => {
        const lookupPath = record.isArtifacts ? `@artifacts/${relPath}` : (record.extraAlias ? `@extra/${record.extraAlias}/${relPath}` : relPath);
        const targetScope = await resolveTaskTargetRoot(liveTask, lookupPath, { writing: false, dataDir: runtime.store?.dataDir });
        const resolvedAlias = targetScope.isExtra ? (targetScope.grant?.alias || null) : null;
        if (Boolean(targetScope.isArtifacts) !== Boolean(record.isArtifacts) || resolvedAlias !== (record.extraAlias || null)) {
          throw Object.assign(new Error('Preview path escapes the bound preview root.'), { code: 'PATH_DENIED' });
        }
        const resolved = await scopedPath(targetScope.root, targetScope.relPath, { withStat: true });
        target = resolved.target;
        const sizeCap = ext === '.pdf' ? MAX_PREVIEW_PDF_BYTES : MAX_PREVIEW_FILE_BYTES;
        return readBoundedFile(target, sizeCap, 'PREVIEW_SIZE', { expectedIdentity: resolved.stat });
      };
      const bytes = typeof runtime.broker?.serialize === 'function'
        ? await runtime.broker.serialize(record.taskId, readFileSafe)
        : await readFileSafe();
      const wantRaw = searchParams?.get?.('raw') === '1';
      const wantDownload = searchParams?.get?.('download') === '1';
      const safeFileName = path.basename(relPath).replace(/[^A-Za-z0-9._-]+/g, '_') || 'artifact';
      if ((ext === '.html' || ext === '.htm') && !wantRaw && !wantDownload) {
        const lookupRoot = record.isArtifacts ? '@artifacts/' : (record.extraAlias ? `@extra/${record.extraAlias}/` : '');
        const rewritten = await rewriteRootRelativePreviewAssets(bytes.toString('utf8'), token, relPath, async cand => {
          try {
            const sc = await resolveTaskTargetRoot(liveTask, `${lookupRoot}${cand}`, { writing: false, dataDir: runtime.store?.dataDir });
            const resolvedCand = await scopedPath(sc.root, sc.relPath);
            return (await fs.stat(resolvedCand)).isFile();
          } catch { return false; }
        });
        const injected = injectPreviewBridge(rewritten, token);
        res.writeHead(200, { ...commonHeaders, 'content-type': 'text/html; charset=utf-8' });
        res.end(injected);
        return;
      }
      if (ext === '.svg' && relPath === record.entry && !wantRaw && !wantDownload) {
        const injected = injectPreviewBridge(wrapSvgAsHtml(bytes.toString('utf8'), relPath), token);
        res.writeHead(200, { ...commonHeaders, 'content-type': 'text/html; charset=utf-8' });
        res.end(injected);
        return;
      }
      if ((ext === '.md' || ext === '.markdown') && relPath === record.entry && !wantRaw && !wantDownload) {
        const renderedMd = renderMarkdownToHtml(bytes.toString('utf8'), { title: path.basename(relPath) });
        const injected = injectPreviewBridge(renderedMd, token);
        res.writeHead(200, { ...commonHeaders, 'content-type': 'text/html; charset=utf-8' });
        res.end(injected);
        return;
      }
      if (IMAGE_ENTRY_RE.test(ext) && relPath === record.entry && !wantRaw && !wantDownload) {
        const encodedEntry = relPath.split('/').map(encodeURIComponent).join('/');
        const rawUrl = `/preview/${token}/${encodedEntry}?raw=1`;
        const injected = injectPreviewBridge(wrapImageAsHtml(rawUrl, path.basename(relPath)), token);
        res.writeHead(200, { ...commonHeaders, 'content-type': 'text/html; charset=utf-8' });
        res.end(injected);
        return;
      }
      if (ext === '.pdf') {
        // Avoid `default-src 'none'` on application/pdf: macOS WKWebView's built-in PDFPlugin
        // needs internal styles/blobs to paint PDF pages instead of rendering a blank white frame.
        const pdfHeaders = {
          'content-security-policy': "frame-ancestors 'self'",
          'x-frame-options': 'SAMEORIGIN',
          'cross-origin-resource-policy': 'same-origin',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'cache-control': 'no-store',
          'accept-ranges': 'bytes',
          'content-length': String(bytes.length),
          'content-type': 'application/pdf',
          'content-disposition': `${wantDownload ? 'attachment' : 'inline'}; filename="${safeFileName}"`,
        };
        res.writeHead(200, pdfHeaders);
        res.end(bytes);
        return;
      }
      const mime = MIME_TYPES[ext];
      const extraHeaders = wantDownload ? { 'content-disposition': `attachment; filename="${safeFileName}"` } : {};
      res.writeHead(200, { ...commonHeaders, ...extraHeaders, 'content-type': mime });
      res.end(bytes);
    } catch (err) {
      const status = err?.code === 'ENOENT' ? 404 : err?.code === 'PATH_DENIED' ? 403 : 400;
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(status === 404 ? 'File not found in workspace preview.' : (err?.message || 'Preview access denied.'));
    }
  }

  function revokeAll() {
    sessions.clear();
  }

  return { createSession, getSessionMeta, serve, revokeTask, revokeAll };
}
