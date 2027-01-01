/* Markdown rendering for model replies with syntax highlighting. */
function messageEscape(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

// Budget source characters plus an upper estimate of repeated regexp scans.
const MARKDOWN_WORK_LIMIT = 1024 * 1024;
const MARKDOWN_FENCE_COST = 128;
const HIGHLIGHT_WORK_LIMIT = 16 * 1024;
const HIGHLIGHT_FENCE_COST = 256;
const HIGHLIGHT_START_WINDOW_MS = 20;

function messageFormatTime() {
  return globalThis.performance?.now?.() ?? Date.now();
}

function markdownBudgetRemaining(source, remaining = MARKDOWN_WORK_LIMIT) {
  remaining -= source.length;
  let lineEnd = source.length;
  let hasUnicodeBreak = false;
  for (let i = source.length - 1; i >= 0 && remaining >= 0; i--) {
    const char = source[i];
    if (char === '\n') {
      lineEnd = i;
      hasUnicodeBreak = false;
    } else if (char === '\u2028' || char === '\u2029') {
      hasUnicodeBreak = true;
    } else if (char === '[' || char === '*' || char === '~' || char === '`' || char === '$') {
      remaining -= lineEnd - i;
    } else if ((char === '^' || char === '_') && source[i + 1] === '{') {
      remaining -= source.length - i;
    } else if (hasUnicodeBreak && /\s/.test(char)) {
      remaining -= lineEnd - i;
    }
  }
  return remaining;
}

function messagePlainText(source) {
  return `<div class="message-text">${messageEscape(source)}</div>`;
}

const TEX_SYMBOLS = Object.freeze({
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', theta: 'θ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  rightarrow: '→', to: '→', mapsto: '↦', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐', leftrightarrow: '↔', Leftrightarrow: '⇔',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', equiv: '≡', sim: '∼', propto: '∝',
  times: '×', div: '÷', cdot: '·', pm: '±', mp: '∓', infty: '∞', sum: '∑', prod: '∏', int: '∫',
  partial: '∂', nabla: '∇', forall: '∀', exists: '∃', in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆',
  cup: '∪', cap: '∩', sqrt: '√', deg: '°', ldots: '…', cdots: '⋯', top: '⊤', bot: '⊥', perp: '⊥',
  langle: '⟨', rangle: '⟩', ell: 'ℓ', hbar: 'ℏ', Re: 'ℜ', Im: 'ℑ'
});

const TEX_BLACKBOARD = Object.freeze({ R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', E: '𝔼', P: 'ℙ', F: '𝔽' });

function readBalancedBraces(str, startIdx) {
  if (str[startIdx] !== '{') return null;
  let depth = 0;
  for (let i = startIdx; i < str.length; i++) {
    if (str[i] === '{') depth++;
    else if (str[i] === '}') {
      depth--;
      if (depth === 0) return { content: str.slice(startIdx + 1, i), end: i + 1 };
    }
  }
  return null;
}

function replaceTexCommand1(str, cmd, render) {
  let out = '', i = 0;
  const needle = `\\${cmd}{`;
  while (i < str.length) {
    const idx = str.indexOf(needle, i);
    if (idx < 0) { out += str.slice(i); break; }
    out += str.slice(i, idx);
    const arg = readBalancedBraces(str, idx + needle.length - 1);
    if (!arg) { out += needle; i = idx + needle.length; continue; }
    out += render(arg.content);
    i = arg.end;
  }
  return out;
}

function replaceTexFrac(str, depth = 0) {
  let out = '', i = 0;
  const needle = '\\frac{';
  while (i < str.length) {
    const idx = str.indexOf(needle, i);
    if (idx < 0) { out += str.slice(i); break; }
    out += str.slice(i, idx);
    const num = readBalancedBraces(str, idx + needle.length - 1);
    if (!num) { out += needle; i = idx + needle.length; continue; }
    let nextIdx = num.end;
    while (nextIdx < str.length && /\s/.test(str[nextIdx])) nextIdx++;
    const den = readBalancedBraces(str, nextIdx);
    if (!den) { out += str.slice(idx, num.end); i = num.end; continue; }
    out += `<span class="md-math-frac"><span class="md-math-num">${formatMathTexInner(num.content, depth + 1)}</span><span class="md-math-den">${formatMathTexInner(den.content, depth + 1)}</span></span>`;
    i = den.end;
  }
  return out;
}

function formatMathTexInner(escaped, depth = 0) {
  if (depth > 16) return escaped;
  let out = String(escaped || '');
  out = out.replace(/\\(?:left|right)\s*([()[\]|.]|\\[{}|])/g, (_, d) => d === '.' ? '' : d.replace(/^\\/, ''));
  out = out.replace(/\\[!,:;]|\\q?quad\b/g, ' ');
  out = replaceTexCommand1(out, 'mathbb', c => c.split('').map(ch => TEX_BLACKBOARD[ch] || ch).join(''));
  out = replaceTexCommand1(out, 'operatorname', c => `<span class="md-math-op">${c}</span>`);
  out = replaceTexCommand1(out, 'text', c => `<span class="md-math-text">${c}</span>`);
  out = replaceTexCommand1(out, 'mathrm', c => `<span class="md-math-op">${c}</span>`);
  out = replaceTexCommand1(out, 'mathbf', c => `<strong>${c}</strong>`);
  out = replaceTexFrac(out, depth);
  out = replaceTexCommand1(out, 'sqrt', c => `<span class="md-math-sqrt">√<span class="md-math-radicand">${formatMathTexInner(c, depth + 1)}</span></span>`);
  out = out.replace(/\\(log|ln|lg|exp|sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|min|max|sup|inf|lim|limsup|liminf|arg|det|dim|ker|deg|gcd|lcm|Pr|mod|bmod|pmod)\b/g, (_, op) => `<span class="md-math-op">${op}</span>`);
  out = out.replace(/\\([A-Za-z]+)/g, (m, name) => Object.hasOwn(TEX_SYMBOLS, name) ? TEX_SYMBOLS[name] : m);
  out = out.replace(/\^\{([^}]+)\}/g, '<sup>$1</sup>').replace(/\^([A-Za-z0-9+-⊤⊥])/g, '<sup>$1</sup>');
  out = out.replace(/_\{([^}]+)\}/g, '<sub>$1</sub>').replace(/_([A-Za-z0-9])/g, '<sub>$1</sub>');
  return out;
}

function formatMathTex(raw) {
  const source = String(raw || '').trim();
  if (source.length > 8192 || (source.match(/\\/g) || []).length > 256) return messageEscape(source);
  return formatMathTexInner(messageEscape(source));
}

// Balanced URL destinations; images become labelled links, never remote loads.
function messageLinkAt(source, start) {
  const image = source[start] === '!';
  const open = start + (image ? 1 : 0);
  if (source[open] !== '[') return null;
  const newline = source.indexOf('\n', start), limit = newline < 0 ? source.length : newline;
  let level = 1, pos = open + 1;
  for (; pos < limit && level; pos++) {
    if (source[pos] === '\\') { pos++; continue; }
    if (source[pos] === '[') level++;
    if (source[pos] === ']') level--;
  }
  if (level || source[pos] !== '(') return null;
  const label = source.slice(open + 1, pos - 1), tail = source.slice(pos + 1, limit);
  let destination = '', end = 0;
  if (tail[0] === '<') {
    end = tail.indexOf('>');
    if (end < 0) return null;
    destination = tail.slice(1, end++);
  } else {
    let nesting = 0;
    for (; end < tail.length; end++) {
      const char = tail[end];
      if (char === '\\' && /[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/.test(tail[end + 1] || '')) { destination += tail[++end]; continue; }
      if (char === '(') nesting++;
      if (char === ')' && !nesting) break;
      if (/\s/.test(char) && !nesting) break;
      if (char === ')') nesting--;
      destination += char;
    }
  }
  const suffix = /^\s*(?:(?:"([^"\n]*)"|'([^'\n]*)')\s*)?\)/.exec(tail.slice(end));
  if (!suffix || /[\s<>\u0000-\u001f\u007f]/.test(destination)) return null;
  const linkEnd = pos + 1 + end + suffix[0].length;
  if (/^(?:https?:\/\/|mailto:)/i.test(destination)) {
    return { label, image, url: destination, title: suffix[1] ?? suffix[2], end: linkEnd };
  }
  // Support safe workspace/artifact file links emitted by models, e.g.
  // [deck.html](@artifacts/deck.html), [app.py](./app.py#L12), [report.pdf](file:///.../report.pdf)
  let rawFile = destination;
  if (/^file:\/\//i.test(rawFile)) {
    try { rawFile = decodeURIComponent(rawFile.replace(/^file:\/\//i, '')); } catch { rawFile = rawFile.replace(/^file:\/\//i, ''); }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawFile)) return null;
  let lineNum = null;
  const hashLine = /#L?(\d+)(?:[-–]L?\d+)?$/.exec(rawFile);
  if (hashLine) {
    lineNum = Number(hashLine[1]);
    rawFile = rawFile.slice(0, hashLine.index);
  }
  const colonLine = /:L?(\d+)(?:[-–]L?\d+)?$/.exec(rawFile);
  if (!lineNum && colonLine) {
    lineNum = Number(colonLine[1]);
    rawFile = rawFile.slice(0, colonLine.index);
  }
  rawFile = rawFile.replace(/^\.\//, '');
  if (!rawFile || rawFile.includes('..') || !/^(?:@|\/)?[A-Za-z0-9._/@-]+$/.test(rawFile)) return null;
  if (!rawFile.includes('/') && !rawFile.includes('.')) return null;
  return { label, image, isFileLink: true, filePath: rawFile, line: lineNum, title: suffix[1] ?? suffix[2], end: linkEnd };
}

function trimBareUrl(raw) {
  let url = String(raw || '');
  while (url.length) {
    const ch = url[url.length - 1];
    if (/[.,;:!?'"`~]/.test(ch)) {
      url = url.slice(0, -1);
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const open = ch === ')' ? '(' : ch === ']' ? '[' : '{';
      let opens = 0, closes = 0;
      for (let i = 0; i < url.length; i++) {
        if (url[i] === open) opens++;
        else if (url[i] === ch) closes++;
      }
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

function normalizeAutoUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /[\s<>"'\u0000-\u001f\u007f]/.test(trimmed)) return null;
  let href = trimmed;
  if (/^(?:localhost|127\.0\.0\.1):\d{2,5}(?:\/[^\s]*)?$/i.test(trimmed)) {
    href = 'http://' + trimmed;
  } else if (!/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(trimmed)) {
    return null;
  }
  try {
    const u = new URL(href);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    const host = u.hostname.toLowerCase();
    const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    return { href: u.href, label: trimmed, isLocal };
  } catch {
    return null;
  }
}

function renderAutoUrlLink(info, { codeSpan = false } = {}) {
  const hrefEsc = messageEscape(info.href);
  const inner = codeSpan ? `<code>${messageEscape(info.label)}</code>` : messageEscape(info.label);
  const cls = `${codeSpan ? 'md-auto-link md-code-link' : 'md-auto-link'}${info.isLocal ? ' md-local-link' : ''}`;
  if (info.isLocal) {
    return `<span class="md-local-link-wrap"><a href="${hrefEsc}" target="_blank" rel="noopener noreferrer" class="${cls}" title="Open in Live Preview (⌘-click for browser)">${inner}</a><a href="${hrefEsc}" target="_blank" rel="noopener noreferrer" class="md-ext-pop" data-open-external="1" title="Open ${hrefEsc} in browser" aria-label="Open ${hrefEsc} in browser"></a></span>`;
  }
  return `<a href="${hrefEsc}" target="_blank" rel="noopener noreferrer" class="${cls}" title="Open ${hrefEsc} in browser">${inner}</a>`;
}

/** What only maths has. Escaped brackets around ordinary words, such as \\(read-only\\), stay as they are. */
const MATHS = /\\[A-Za-z]|[\^=+<>]|_(?:\{|[A-Za-z0-9](?![A-Za-z]))|[A-Za-z0-9)]\s*\*\s*[A-Za-z0-9(]/;

function messageInline(text, depth = 0, inLink = false) {
  const rawInput = String(text);
  if (depth > 2 || (depth === 0 && markdownBudgetRemaining(rawInput) < 0)) return messageEscape(rawInput);
  const source = rawInput;
  const unesc = messageEscape;
  // Single linear pass: index every maximal backtick run, then link each run
  // to the next run of the same length so code-span closers are O(1) lookups.
  const runs = [], runAt = new Map();
  for (let k = 0; k < source.length;) {
    if (source[k] !== '`') { k++; continue; }
    let e = k;
    while (source[e] === '`') e++;
    runAt.set(k, runs.length);
    runs.push([k, e - k]);
    k = e;
  }
  const closer = new Array(runs.length), lastByLen = new Map();
  for (let r = runs.length - 1; r >= 0; r--) {
    closer[r] = lastByLen.get(runs[r][1]);
    lastByLen.set(runs[r][1], r);
  }
  const spans = /(`+)|\*\*((?:`[^`\n]+`|[^*`\n]|\*(?!\*))+)\*\*|\*([^*\n]+)\*|(?<![A-Za-z0-9_])_([^_\n]+?)_(?![A-Za-z0-9_])|~~([^~\n]+)~~|(!?\[)|(<(?:https?:\/\/|mailto:)[^<>\s]+>)|(?<![A-Za-z0-9._/@:=-])(https?:\/\/[^\s<>'"]+|(?:localhost|127\.0\.0\.1):\d{2,5}(?:\/[^\s<>'"]*)?)|(?<![\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)|\\\(([^\n]{1,400}?)\\\)|\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g;
  let html = '', end = 0, newline = -1, match;
  while ((match = spans.exec(source))) {
    const [whole, ticks, strong, emStar, emUnder, strike, linkStart, autoLink, bareUrl, dollarMath, roundMath, escaped] = match;
    if (roundMath !== undefined && !MATHS.test(roundMath) && !/^\s*[A-Za-z0-9]{1,2}\s*$/.test(roundMath)) { // Ordinary text in escaped brackets.
      html += unesc(source.slice(end, match.index)) + '(';
      end = spans.lastIndex = match.index + 2;
      continue;
    }
    const inlineMath = dollarMath ?? roundMath?.trim();
    if (escaped !== undefined) {
      html += unesc(source.slice(end, match.index)) + messageEscape(escaped);
      end = spans.lastIndex;
      continue;
    }
    if (linkStart !== undefined || autoLink !== undefined) {
      const link = autoLink ? { url: autoLink.slice(1, -1), label: autoLink.slice(1, -1), end: spans.lastIndex } : messageLinkAt(source, match.index);
      if (!link || inLink) continue;
      if (link.isFileLink) {
        const lineAttr = Number.isInteger(link.line) && link.line > 0 ? ` data-open-workspace-line="${link.line}"` : '';
        const titleAttr = ` title="Open ${messageEscape(link.filePath)}"`;
        html += unesc(source.slice(end, match.index)) + `<button type="button" class="inline-file-link" data-open-workspace-file="${messageEscape(link.filePath)}"${lineAttr}${titleAttr}>` +
          messageInline(link.label, depth + 1, true) + '</button>';
      } else {
        html += unesc(source.slice(end, match.index)) + '<a href="' + messageEscape(link.url) + '" target="_blank" rel="noopener noreferrer"' +
          (link.title === undefined ? '' : ' title="' + messageEscape(link.title) + '"') + '>' +
          (link.image ? 'Image: ' : '') + (autoLink ? messageEscape(link.label) : messageInline(link.label, depth + 1, true)) + '</a>';
      }
      end = spans.lastIndex = link.end;
      continue;
    }
    if (bareUrl !== undefined) {
      if (inLink) continue;
      const trimmed = trimBareUrl(bareUrl);
      const info = normalizeAutoUrl(trimmed);
      if (!info) continue;
      html += unesc(source.slice(end, match.index)) + renderAutoUrlLink(info);
      end = spans.lastIndex = match.index + trimmed.length;
      continue;
    }
    const em = emStar !== undefined ? emStar : emUnder;
    if (inlineMath !== undefined) {
      // Skip likely currency spans (e.g. "$100 and $200") that contain no math operators or LaTeX macros.
      if (/^\d[\d,.\s]*(?:[kKmMbB])?$/.test(inlineMath) || (!/[\\^_=+\-*/<>()α-ωΑ-Ω]/.test(inlineMath) && /\s/.test(inlineMath))) {
        spans.lastIndex = match.index + 1;
        continue;
      }
    }
    if (strike !== undefined) {
      let slashes = 0;
      for (let p = match.index - 1; p >= end && source[p] === '\\'; p--) slashes++;
      if (slashes % 2 === 1) {
        spans.lastIndex = match.index + 1;
        continue;
      }
    }
    if (ticks !== undefined) {
      const open = match.index + ticks.length;
      if (newline < open) {
        newline = source.indexOf('\n', open);
        if (newline < 0) newline = source.length;
      }
      const close = closer[runAt.get(match.index)];
      if (close === undefined || runs[close][0] > newline || runs[close][0] === open) continue;
      let code = source.slice(open, runs[close][0]);
      if (ticks.length > 1 && code.length > 2 && code[0] === ' ' && code[code.length - 1] === ' ' && code.trim()) code = code.slice(1, -1);
      const codeUrl = !inLink ? normalizeAutoUrl(code) : null;
      html += unesc(source.slice(end, match.index)) + (codeUrl ? renderAutoUrlLink(codeUrl, { codeSpan: true }) : '<code>' + messageEscape(code) + '</code>');
      end = runs[close][0] + ticks.length;
      spans.lastIndex = end;
      continue;
    }
    html += unesc(source.slice(end, match.index));
    if (strong !== undefined) html += '<strong>' + messageInline(strong, depth + 1, inLink) + '</strong>';
    else if (em !== undefined) html += '<em>' + messageInline(em, depth + 1, inLink) + '</em>';
    else if (strike !== undefined) html += '<del>' + messageInline(strike, depth + 1, inLink) + '</del>';
    else if (inlineMath !== undefined) html += '<span class="md-math-inline">' + formatMathTex(inlineMath) + '</span>';
    end = match.index + whole.length;
  }
  return html + unesc(source.slice(end));
}

const CODE_LANG_ALIASES = Object.freeze({
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  py: 'python', py3: 'python', python3: 'python', pyi: 'python',
  sh: 'bash', shell: 'bash', zsh: 'bash', fish: 'bash',
  yml: 'yaml',
  html: 'xml', htm: 'xml', svg: 'xml', xhtml: 'xml', svelte: 'xml', vue: 'xml',
  docker: 'dockerfile',
  rs: 'rust', rb: 'ruby', kt: 'kotlin', kts: 'kotlin',
  cs: 'csharp', 'c#': 'csharp',
  cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp', 'c++': 'cpp',
  h: 'c',
  m: 'objectivec', mm: 'objectivec', objc: 'objectivec',
  pl: 'perl', pm: 'perl',
  ex: 'elixir', exs: 'elixir',
  hs: 'haskell',
  ps: 'powershell', ps1: 'powershell', psm1: 'powershell', pwsh: 'powershell',
  tf: 'hcl', tfvars: 'hcl', terraform: 'hcl',
  cfg: 'ini', conf: 'ini', properties: 'ini',
  proto: 'protobuf', gql: 'graphql',
  sol: 'solidity',
  asm: 'x86asm', s: 'x86asm', nasm: 'x86asm', arm: 'x86asm', armasm: 'x86asm',
  tex: 'latex',
  mk: 'makefile', make: 'makefile',
  md: 'markdown', mdx: 'markdown',
  dotenv: 'env',
  txt: 'plaintext', text: 'plaintext'
});

function normalizeCodeLanguage(language) {
  const raw = String(language || '').trim().toLowerCase();
  if (!raw) return '';
  return Object.hasOwn(CODE_LANG_ALIASES, raw) ? CODE_LANG_ALIASES[raw] : raw;
}

function highlightCode(code, language, budget) {
  if (/^(diff|patch)$/i.test(language)) {
    const colors = { '+': 'patch-add', '-': 'patch-remove', '@': 'patch-hunk' };
    return messageEscape(code).replace(/^(?:[+-]|@@).*$/gm, line =>
      '<span class="' + colors[line[0]] + '">' + line + '</span>');
  }
  if (typeof hljs === 'undefined') return messageEscape(code);
  try {
    const lang = normalizeCodeLanguage(language);
    // Avoid hljs.highlightAuto() which compiles every registered grammar on first call.
    if (!lang || !hljs.getLanguage(lang)) return messageEscape(code);
    if (budget) {
      const cost = code.length + HIGHLIGHT_FENCE_COST;
      if (cost > budget.remaining || messageFormatTime() >= budget.deadline) return messageEscape(code);
      budget.remaining -= cost;
    }
    return hljs.highlight(code, { language: lang }).value;
  } catch {
    return messageEscape(code);
  }
}

function highlightCodeLine(line, language) {
  if (!line) return ' ';
  if (typeof hljs === 'undefined') return messageEscape(line);
  try {
    const lang = normalizeCodeLanguage(language);
    if (lang && hljs.getLanguage(lang)) return hljs.highlight(line, { language: lang, ignoreIllegals: true }).value;
  } catch {}
  return messageEscape(line);
}

function splitHighlightedLines(highlightedHtml) {
  const rawLines = String(highlightedHtml).split('\n');
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const openTags = [];
  return rawLines.map(line => {
    const prefix = openTags.join('');
    const tagRe = /<\/?span\b[^>]*>/gi;
    let m;
    while ((m = tagRe.exec(line)) !== null) {
      if (m[0].startsWith('</')) openTags.pop();
      else openTags.push(m[0]);
    }
    const suffix = openTags.length ? '</span>'.repeat(openTags.length) : '';
    return line ? `${prefix}${line}${suffix}` : '';
  });
}

function wrapCodeLines(highlightedHtml) {
  return splitHighlightedLines(highlightedHtml).map(content => `<span class="code-line">${content}</span>`).join('\n');
}

function messageFenceAt(lines, index) {
  const open = /^( {0,3})(`{3,}|~{3,})([^\n]*)$/.exec(lines[index]);
  if (!open || (open[2][0] === '`' && open[3].includes('`'))) return null;
  let next = index + 1;
  const close = new RegExp('^ {0,3}' + open[2][0] + '{' + open[2].length + ',}[ \\t]*$');
  const body = [];
  while (next < lines.length && !close.test(lines[next])) {
    body.push(lines[next++].replace(new RegExp('^ {0,' + open[1].length + '}'), ''));
  }
  const closed = next < lines.length;
  return { content: body.join('\n') + (closed && body.length ? '\n' : ''), language: open[3].trim().split(/\s/)[0].slice(0, 32), closed, next: closed ? next + 1 : next };
}

function splitMessageFences(source) {
  const lines = String(source).replace(/\r\n?/g, '\n').split('\n'), parts = [];
  let prose = [];
  const flush = () => { if (prose.length) parts.push({ text: prose.join('\n') }); prose = []; };
  for (let i = 0; i < lines.length;) {
    const fence = messageFenceAt(lines, i);
    if (!fence) { prose.push(lines[i++]); continue; }
    flush(); parts.push(fence); i = fence.next;
  }
  flush();
  return parts;
}

function messageMarkdown(text, options = {}) {
  const source = String(text);
  const normalized = source.replace(/\r\n?/g, '\n');
  if ((options.depth || 0) > 12 || (!options.budgetChecked && markdownBudgetRemaining(normalized) < 0)) return messagePlainText(source);
  const lines = normalized.split('\n');
  const tableDivider = /^\|?\s*[-:][-| :]*$/;
  const blocks = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const fence = messageFenceAt(lines, i);
    if (fence) {
      blocks.push(options.renderFence ? options.renderFence(fence) : '<pre><code>' + highlightCode(fence.content, fence.language) + '</code></pre>');
      i = fence.next; continue;
    }

    // Strip raw standalone protocol markers (e.g. PLAN_READY) from rendered assistant prose
    if (/^\s*PLAN_READY\s*$/.test(line)) { i++; continue; }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { blocks.push('<hr>'); i++; continue; }

    // Heading
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const level = Math.min(heading[1].length + 2, 6);
      blocks.push(`<h${level}>${messageInline(heading[2])}</h${level}>`); i++; continue;
    }

    // Display Math block ($$...$$)
    if (line.trim() === '$$' || (/^\$\$.+\$\$$/.test(line.trim()) && line.trim().length > 4)) {
      const trimmed = line.trim();
      if (trimmed.length > 4 && trimmed.startsWith('$$') && trimmed.endsWith('$$')) {
        blocks.push(`<div class="md-math-block" role="math">${formatMathTex(trimmed.slice(2, -2))}</div>`);
        i++; continue;
      }
      const mathLines = [];
      i++;
      while (i < lines.length && lines[i].trim() !== '$$') { mathLines.push(lines[i++]); }
      if (i < lines.length && lines[i].trim() === '$$') i++;
      blocks.push(`<div class="md-math-block" role="math">${formatMathTex(mathLines.join('\n'))}</div>`);
      continue;
    }

    // Display Math block (\\[...\\])
    const square = /^\s*\\\[(.*)$/.exec(line);
    if (square) {
      let last = i;
      while (last < lines.length && last - i < 60 && !/\\\]\s*$/.test(lines[last]) && lines[last].trim() && !/^\s*```/.test(lines[last])) last++;
      const math = last < lines.length && /\\\]\s*$/.test(lines[last]) ? lines.slice(i, last + 1).join('\n').replace(/^\s*\\\[/, '').replace(/\\\]\s*$/, '') : '';
      if (MATHS.test(math)) {
        blocks.push(`<div class="md-math-block" role="math">${formatMathTex(math.trim())}</div>`);
        i = last + 1; continue;
      }
    }

    // Blockquote & GitHub-style Callouts (> [!NOTE], > [!TIP], > [!IMPORTANT], > [!WARNING], > [!CAUTION])
    if (line.startsWith('> ') || line === '>') {
      const quoteLines = [];
      while (i < lines.length && (lines[i].startsWith('> ') || lines[i] === '>')) {
        quoteLines.push(lines[i].replace(/^>\s?/, '')); i++;
      }
      const calloutMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i.exec(quoteLines[0] || '');
      if (calloutMatch) {
        const kind = calloutMatch[1].toLowerCase();
        const label = calloutMatch[1].toUpperCase();
        const rest = [calloutMatch[2], ...quoteLines.slice(1)];
        blocks.push(`<aside class="md-callout callout-${kind}"><strong class="md-callout-title">${label}</strong><div class="md-callout-body">${messageMarkdown(rest.join('\n'), { ...options, depth: (options.depth || 0) + 1 })}</div></aside>`);
        continue;
      }
      blocks.push(`<blockquote>${messageMarkdown(quoteLines.join('\n'), { ...options, depth: (options.depth || 0) + 1 })}</blockquote>`); continue;
    }

    // Keep actual parent/child list structure, including continued paragraphs
    // and fenced code inside an item. Bound recursion for hostile indentation.
    const listPattern = /^( *)(?:([-+*])|([0-9]{1,9})[.)])\s+(.+)$/;
    const list = listPattern.exec(line);
    if (list) {
      const ordered = Boolean(list[3]), baseIndent = list[1].length, items = [];
      const start = ordered ? Number(list[3]) : null;
      let hasTasks = false;
      while (i < lines.length) {
        const item = listPattern.exec(lines[i]);
        if (!item || item[1].length !== baseIndent || Boolean(item[3]) !== ordered) break;
        const contentIndent = lines[i].length - item[4].length;
        const body = [item[4]];
        i++;
        while (i < lines.length) {
          const nextItem = listPattern.exec(lines[i]);
          if (nextItem && nextItem[1].length <= baseIndent) break;
          if (!lines[i].trim()) {
            if (i + 1 < lines.length && lines[i + 1].startsWith(' '.repeat(contentIndent))) { body.push(''); i++; continue; }
            break;
          }
          if (!lines[i].startsWith(' '.repeat(contentIndent))) break;
          body.push(lines[i++].slice(contentIndent));
        }
        const task = /^\[([ xX])\](?:\s+(.*))?$/.exec(body[0]);
        const nested = (options.depth || 0) > 0 ? ' md-nested-item' : '';
        if (task) { hasTasks = true; body[0] = task[2] || ''; }
        const bodyHtml = messageMarkdown(body.join('\n'), { ...options, depth: (options.depth || 0) + 1 });
        if (task) {
          const checked = task[1].toLowerCase() === 'x';
          items.push(`<li class="md-task-item${checked ? ' is-checked' : ''}${nested}"><input class="md-checkbox${checked ? ' is-checked' : ''}" type="checkbox" disabled${checked ? ' checked' : ''} aria-label="${checked ? 'Checked' : 'Unchecked'}"><div class="md-task-label">${bodyHtml}</div></li>`);
        } else items.push(`<li${nested ? ` class="${nested.trim()}"` : ''}>${bodyHtml}</li>`);
      }
      const tag = ordered ? 'ol' : 'ul';
      const attrs = ordered ? ` start="${start}"` : hasTasks ? ' class="md-task-list"' : '';
      blocks.push(`<${tag}${attrs}>${items.join('')}</${tag}>`); continue;
    }

    // Table (simple GFM)
    if (line.includes('|') && i + 1 < lines.length && tableDivider.test(lines[i + 1])) {
      const parseRow = row => {
        let source = row.startsWith('|') ? row.slice(1) : row;
        if (source.endsWith('|')) {
          let slashes = 0;
          for (let k = source.length - 2; k >= 0 && source[k] === '\\'; k--) slashes++;
          if (slashes % 2 === 0) source = source.slice(0, -1);
        }
        const cells = [];
        let cell = '';
        for (let k = 0; k < source.length; k++) {
          if (source[k] === '\\' && source[k + 1] === '|') {
            let slashes = 0;
            for (let p = k; p >= 0 && source[p] === '\\'; p--) slashes++;
            if (slashes % 2 === 1) {
              cell += '|';
              k++;
              continue;
            }
          }
          if (source[k] === '|') {
            cells.push(cell.trim());
            cell = '';
          } else {
            cell += source[k];
          }
        }
        cells.push(cell.trim());
        return cells;
      };
      const headers = parseRow(line);
      const alignRow = parseRow(lines[i + 1]);
      const aligns = alignRow.map(c => {
        if (c.startsWith(':') && c.endsWith(':')) return 'center';
        if (c.endsWith(':')) return 'right';
        return 'left';
      });
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|')) {
        rows.push(parseRow(lines[i])); i++;
      }
      const headHtml = headers.map((h, j) => `<th class="md-align-${aligns[j] || 'left'}">${messageInline(h)}</th>`).join('');
      const bodyHtml = rows.map(row => `<tr>${row.map((c, j) => `<td class="md-align-${aligns[j] || 'left'}">${messageInline(c)}</td>`).join('')}</tr>`).join('');
      blocks.push(`<div class="md-table-scroll" tabindex="0" role="region" aria-label="Table"><table><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`); continue;
    }

    // Paragraph
    const paragraph = [line]; i++;
    while (i < lines.length && lines[i].trim() && !/^(?:#{1,6}\s|\s*(?:[-+*]|[0-9]+[.)])\s|>\s?|(-{3,}|\*{3,}|_{3,})\s*$)/.test(lines[i])) {
      if (messageFenceAt(lines, i) || lines[i].trim() === '$$' || /^\s*\\\[\s*$/.test(lines[i]) || (/^\s*\\\[/.test(lines[i]) && MATHS.test(lines[i].replace(/\\[[\]]/g, '')))) break;
      if (lines[i].includes('|') && i + 1 < lines.length && tableDivider.test(lines[i + 1])) break;
      paragraph.push(lines[i++]);
    }
    blocks.push(`<p>${messageInline(paragraph.join('\n'))}</p>`);
  }
  return `<div class="message-markdown">${blocks.join('')}</div>`;
}

function tryFileWrite(content, language) {
  if (!/^json$/i.test(language)) return null;
  const trimmed = content.trim();
  try {
    const obj = JSON.parse(trimmed);
    if (typeof obj.path === 'string' && typeof obj.content === 'string' && Object.keys(obj).every(key => ['path', 'content'].includes(key))) return obj;
    return null;
  } catch {}
  const pathMatch = /^\s*\{\s*"path"\s*:\s*"([^"]+)"\s*,\s*"content"\s*:\s*"/.exec(trimmed);
  if (pathMatch) {
    let body = trimmed.slice(pathMatch[0].length);
    const truncated = /\[Display truncated/.test(body) || !trimmed.endsWith('}');
    body = body.replace(/"\s*\}\s*$/, '').replace(/\n\[Display truncated[^\]]*\]"?\s*\}?\s*$/, '');
    try { body = JSON.parse('"' + body + '"'); } catch { body = body.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\'); }
    return { path: pathMatch[1], content: body, truncated };
  }
  return null;
}

const FILE_COPY_STORE = new Map();
let fileCopyCounter = 0;
if (typeof window !== 'undefined') window.__g0dFileCopyStore = FILE_COPY_STORE;

function renderFileCard(file, { registerCopy = true, highlightBudget = null } = {}) {
  const ext = file.path.split('.').pop().toLowerCase();
  const lang = ext || 'text';
  const lines = file.content.split('\n').length;
  const preview = file.content.length > 2000 ? file.content.slice(0, 2000) + '\n…' : file.content;
  const highlighted = highlightCode(preview, lang, highlightBudget);
  let copyAttr = '';
  if (registerCopy && !file.truncated) {
    const copyId = `fc_${++fileCopyCounter}`;
    FILE_COPY_STORE.set(copyId, file.content);
    if (FILE_COPY_STORE.size > 400) {
      const oldest = FILE_COPY_STORE.keys().next().value;
      if (oldest) FILE_COPY_STORE.delete(oldest);
    }
    copyAttr = ` data-copy-full-id="${copyId}"`;
  }
  const isRenderable = /^(html?|svg)$/.test(ext) && !file.truncated;
  const encodeUtf8Base64 = str => {
    try {
      const bytes = new TextEncoder().encode(String(str));
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(bin);
    } catch { return ''; }
  };
  const previewPayload = isRenderable ? encodeUtf8Base64(file.content) : '';
  const previewBtn = previewPayload ? `<button type="button" class="file-card-preview" data-preview-content="${messageEscape(previewPayload)}" aria-label="Preview ${messageEscape(file.path)}">Preview</button>` : '';
  const truncNote = file.truncated ? '<span class="file-card-truncated">Content truncated in display</span>' : '';
  const lineCount = `<span class="file-card-lines">${lines}${file.truncated ? '+' : ''} line${lines !== 1 ? 's' : ''}</span>`;
  return `<div class="file-card"><div class="file-card-header"><span class="file-card-icon" aria-hidden="true"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2.5h5.5L13 6v7.5H4z"/><path d="M9.5 2.5V6H13"/></svg></span><span class="file-card-path">${messageEscape(file.path)}</span>${lineCount}${truncNote}<span class="file-card-actions"><button type="button" class="code-copy" data-copy-code${copyAttr || ' disabled title="Full file unavailable. Open it in Files to copy."'} aria-label="Copy file content">Copy</button>${previewBtn}</span></div><pre class="message-code hljs file-card-code" tabindex="0" role="region" aria-label="Contents of ${messageEscape(file.path)}"><code>${highlighted}</code></pre></div>`;
}

const FORMAT_BODY_CACHE = new Map();
const FORMAT_BODY_CACHE_MAX = 400;

function formatMessageBody(text, markdown = false, { cache = true, fileCards = true } = {}) {
  const raw = String(text ?? '');
  const canCache = Boolean(cache && fileCards && raw.length <= 65536 && !/(?:`{3,}|~{3,})\s*mermaid\b/i.test(raw));
  const cacheKey = canCache ? `${markdown ? '1' : '0'}:${raw}` : '';
  if (canCache) {
    const hit = FORMAT_BODY_CACHE.get(cacheKey);
    if (hit !== undefined) {
      // Refresh LRU recency
      FORMAT_BODY_CACHE.delete(cacheKey);
      FORMAT_BODY_CACHE.set(cacheKey, hit);
      return hit;
    }
  }
  const highlightBudget = {
    remaining: HIGHLIGHT_WORK_LIMIT,
    deadline: messageFormatTime() + HIGHLIGHT_START_WINDOW_MS,
  };
  if (markdown && raw.length > MARKDOWN_WORK_LIMIT) return messagePlainText(raw);
  const normalizedRaw = markdown ? raw.replace(/\r\n?/g, '\n') : raw;
  const parts = splitMessageFences(normalizedRaw);
  if (markdown) {
    let remaining = MARKDOWN_WORK_LIMIT;
    for (const part of parts) {
      remaining = part.text === undefined
        ? remaining - part.content.length - MARKDOWN_FENCE_COST
        : markdownBudgetRemaining(part.text, remaining);
      if (remaining < 0) return messagePlainText(raw);
    }
  }
  let hasFileCard = false;
  const renderFence = ({ content, language, closed: isClosedFence }) => {
    const displayLang = language || 'code';
    const fileWrite = fileCards ? tryFileWrite(content, language) : null;
    if (fileWrite) { hasFileCard = true; return renderFileCard(fileWrite, { registerCopy: Boolean(cache), highlightBudget }); }
    const highlighted = highlightCode(content, language, highlightBudget);
    const lineCount = content ? content.replace(/\n$/, '').split('\n').length : 0;
    const isCollapsible = lineCount >= 2;
    const startCollapsed = lineCount > 120;
    const lineLabel = lineCount > 1 ? `<span class="code-line-count">${lineCount} lines</span>` : '';
    const baseLang = language.split(/[:\s]/)[0].toLowerCase();
    const isMermaid = baseLang === 'mermaid';
    const mermaidRenderer = (typeof window !== 'undefined' && typeof window.renderMermaidToSvg === 'function')
      ? window.renderMermaidToSvg
      : ((typeof globalThis !== 'undefined' && typeof globalThis.renderMermaidToSvg === 'function') ? globalThis.renderMermaidToSvg : null);
    const canRenderMermaidInline = isMermaid && mermaidRenderer && isClosedFence;
    const inlineMermaidSvg = canRenderMermaidInline ? mermaidRenderer(content) : null;
    const numbered = lineCount > 1 ? wrapCodeLines(highlighted) : highlighted;
    const numberedCls = lineCount > 1 ? ' has-line-numbers' : '';
    if (inlineMermaidSvg) {
      return `<div class="message-code-block mermaid-inline-block" data-mermaid-mode="diagram"><div class="message-code-header"><span class="code-lang-group"><span class="message-code-lang">mermaid</span>${lineLabel}</span><span class="code-header-actions"><span class="mermaid-tab-group" role="group" aria-label="Mermaid view"><button type="button" class="code-action-btn is-active" data-mermaid-tab="diagram" aria-pressed="true">Diagram</button><button type="button" class="code-action-btn" data-mermaid-tab="source" aria-pressed="false">Source</button></span><button type="button" class="code-action-btn code-preview-btn" data-preview-code data-preview-lang="mermaid" aria-label="Open Mermaid diagram in Live Artifact Dock">▶ Dock</button><button type="button" class="code-copy" data-copy-code aria-label="Copy Mermaid source">Copy</button></span></div><div class="mermaid-inline-canvas" tabindex="0" role="region" aria-label="Rendered Mermaid diagram; scroll to explore">${inlineMermaidSvg}</div><pre class="message-code hljs${numberedCls} hidden" tabindex="0" role="region" aria-label="Mermaid source"><code>${numbered}</code></pre></div>`;
    }
    if (isMermaid && !content.trim()) {
      return `<div class="message-code-block mermaid-empty-block"><div class="message-code-header"><span class="code-lang-group"><span class="message-code-lang">mermaid</span></span></div><div class="mermaid-empty-note">Empty Mermaid diagram block.</div></div>`;
    }
    const isPreviewable = /^(?:html?|svg)$/i.test(baseLang) || (/^xml$/i.test(baseLang) && /^\s*<(?:!doctype\s+html|html|svg)/i.test(content));
    const previewCodeBtn = isPreviewable ? `<button type="button" class="code-action-btn code-preview-btn" data-preview-code data-preview-lang="${messageEscape(baseLang || 'html')}" aria-label="${isMermaid ? 'Render Mermaid diagram' : 'Run live preview'}">${isMermaid ? '▶ Diagram' : '▶ Preview'}</button>` : '';
    const diagramNote = isMermaid ? '<div class="mermaid-source-note">' + (isClosedFence ? 'Diagram syntax is not supported by the offline renderer. Complete source is shown below.' : 'Diagram is still arriving. Source is shown until the block is complete.') + '</div>' : '';
    const collapseBtn = isCollapsible ? `<button type="button" class="code-action-btn" data-collapse-code aria-expanded="${startCollapsed ? 'false' : 'true'}" aria-label="${startCollapsed ? 'Expand' : 'Collapse'} code block">${startCollapsed ? 'Expand' : 'Collapse'}</button>` : '';
    const wrapBtn = `<button type="button" class="code-action-btn" data-wrap-code aria-pressed="false" aria-label="Toggle word wrap">Wrap</button>`;
    const collapsedCls = startCollapsed ? ' is-collapsed' : '';
    return `<div class="message-code-block${collapsedCls}"><div class="message-code-header"><span class="code-lang-group"><span class="message-code-lang">${messageEscape(displayLang)}</span>${lineLabel}</span><span class="code-header-actions">${previewCodeBtn}${collapseBtn}${wrapBtn}<button type="button" class="code-copy" data-copy-code aria-label="Copy code block">Copy</button></span></div>${diagramNote}<pre class="message-code hljs${numberedCls}" tabindex="0" role="region" aria-label="Code block"><code>${numbered}</code></pre></div>`;
  };
  const rendered = markdown
    ? messageMarkdown(normalizedRaw, { renderFence, budgetChecked: true })
    : parts.map(part => part.text === undefined ? renderFence(part) : messagePlainText(part.text)).join('');
  if (canCache && !hasFileCard) {
    if (FORMAT_BODY_CACHE.size >= FORMAT_BODY_CACHE_MAX) {
      const oldest = FORMAT_BODY_CACHE.keys().next().value;
      if (oldest !== undefined) FORMAT_BODY_CACHE.delete(oldest);
    }
    FORMAT_BODY_CACHE.set(cacheKey, rendered);
  }
  return rendered;
}
