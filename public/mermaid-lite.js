'use strict';

/* Zero-dependency offline Mermaid -> SVG renderer for G0DC0D3 Live Artifact Canvas.
 * Supports basic flowcharts, sequences, states, and pie charts. Unsupported
 * constructs return null; callers retain source instead of drawing a fiction. */
(function initMermaidLite() {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  let markerSeq = 0;

  function statements(code) {
    const out = [];
    let current = '', quote = '', escaped = false, comment = false, brackets = 0;
    for (let pos = 0; pos < code.length; pos++) {
      const c = code[pos];
      if (comment && c !== '\n') continue;
      if (c === '\n') comment = false;
      if (!quote && !brackets && c === '%' && code[pos + 1] === '%') { comment = true; continue; }
      if (escaped) { current += c; escaped = false; continue; }
      if (c === '\\') { current += c; escaped = true; continue; }
      if (c === '"') quote = quote ? '' : c;
      if (!quote && '([{'.includes(c)) brackets++;
      if (!quote && ')]}'.includes(c)) brackets = Math.max(0, brackets - 1);
      const flowStatements = /^(?:flowchart|graph|stateDiagram)\b/.test(out[0] || current.trim());
      if ((c === '\n' || c === ';' && !brackets && flowStatements) && !quote) {
        if (current.trim() && !current.trim().startsWith('%%')) out.push(current.trim());
        current = '';
        if (c === '\n') brackets = 0;
      } else current += c;
    }
    if (quote) return null;
    if (current.trim() && !current.trim().startsWith('%%')) out.push(current.trim());
    return out;
  }

  function labelLines(label, max = 27) {
    const words = String(label).replace(/<br\s*\/?>/gi, '\n').split(/(\s+)/);
    const lines = []; let line = '';
    for (let word of words) {
      if (word.includes('\n')) { lines.push(line.trim()); line = ''; continue; }
      if ((line + word).length > max && line.trim()) { lines.push(line.trim()); line = ''; }
      while (word.length > max) { lines.push(word.slice(0, max)); word = word.slice(max); }
      line += word;
    }
    if (line.trim() || !lines.length) lines.push(line.trim());
    return lines;
  }

  function textLines(label, x, y, max = 27) {
    const lines = labelLines(label, max), start = y - (lines.length - 1) * 8;
    return lines.map((line, i) => `<tspan x="${x}" y="${start + i * 16}">${esc(line)}</tspan>`).join(' ');
  }

  function parseNodeToken(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    const patterns = [
      { re: /^([A-Za-z0-9_.-]+)\["([\s\S]*)"\]$/, shape: 'rect' },
      { re: /^([A-Za-z0-9_.-]+)\("([\s\S]*)"\)$/, shape: 'round' },
      { re: /^([A-Za-z0-9_.-]+)\{"([\s\S]*)"\}$/, shape: 'diamond' },
      { re: /^([A-Za-z0-9_.-]+)\(\[([^\]]+)\]\)$/, shape: 'stadium' },
      { re: /^([A-Za-z0-9_.-]+)\[\(([^)]+)\)\]$/, shape: 'cylinder' },
      { re: /^([A-Za-z0-9_.-]+)\(\(([^)]+)\)\)$/, shape: 'circle' },
      { re: /^([A-Za-z0-9_.-]+)\{([^}]+)\}$/, shape: 'diamond' },
      { re: /^([A-Za-z0-9_.-]+)\[([^\]]+)\]$/, shape: 'rect' },
      { re: /^([A-Za-z0-9_.-]+)\(([^)]+)\)$/, shape: 'round' },
      { re: /^([A-Za-z0-9_.-]+)$/, shape: 'rect' }
    ];
    for (const p of patterns) {
      const m = p.re.exec(s);
      if (m) {
        const id = m[1];
        const label = (m[2] || id).trim().replace(/^["']|["']$/g, '');
        return { id, label, shape: p.shape };
      }
    }
    return null;
  }

  function paletteFor(theme) {
    const isLight = theme === 'light' || (theme !== 'dark' && typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'light');
    return isLight
      ? {
          bg: '#faf9f7',
          edge: '#2563eb',
          edgeLblBg: '#ffffff',
          edgeLblBorder: '#cbd5e1',
          edgeLblText: '#334155',
          nodeRectBg: '#f1f5f9',
          nodeRectBorder: '#4f46e5',
          nodeRoundBg: '#ecfdf5',
          nodeRoundBorder: '#059669',
          nodeCircleBg: '#eff6ff',
          nodeCircleBorder: '#0284c7',
          nodeDiamondBg: '#faf5ff',
          nodeDiamondBorder: '#9333ea',
          text: '#0f172a',
          lifeline: '#94a3b8',
          actorBg: '#eef2ff',
          actorBorder: '#6366f1',
          actorText: '#1e1b4b',
          noteBg: '#fefce8',
          noteBorder: '#ca8a04',
          noteText: '#713f12',
          msgText: '#1e293b',
        }
      : {
          bg: '#0b0f1a',
          edge: '#38bdf8',
          edgeLblBg: '#0f172a',
          edgeLblBorder: '#475569',
          edgeLblText: '#cbd5e1',
          nodeRectBg: '#181c2e',
          nodeRectBorder: '#818cf8',
          nodeRoundBg: '#12263a',
          nodeRoundBorder: '#34d399',
          nodeCircleBg: '#172554',
          nodeCircleBorder: '#38bdf8',
          nodeDiamondBg: '#2b1742',
          nodeDiamondBorder: '#c084fc',
          text: '#f8fafc',
          lifeline: '#334155',
          actorBg: '#1e1b4b',
          actorBorder: '#8b5cf6',
          actorText: '#f5f3ff',
          noteBg: '#1e293b',
          noteBorder: '#eab308',
          noteText: '#fef08a',
          msgText: '#e2e8f0',
        };
  }

  function renderFlowchart(lines, dirRaw, pal) {
    const dir = /^(LR|RL|BT)$/i.test(dirRaw) ? dirRaw.toUpperCase() : 'TD';
    const horiz = dir === 'LR' || dir === 'RL';
    const nodes = new Map();
    const edges = [];

    const ensureNode = tok => {
      const parsed = parseNodeToken(tok);
      if (!parsed) return null;
      const existing = nodes.get(parsed.id);
      if (!existing) {
        nodes.set(parsed.id, { ...parsed, inDeg: 0, out: [] });
      } else if (parsed.label !== parsed.id) {
        existing.label = parsed.label;
        existing.shape = parsed.shape;
      }
      return parsed.id;
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('%%')) continue;
      if (/^(?:subgraph(?:\s|$)|end$|(?:classDef|class|style|linkStyle|click)\s)/.test(line)) return null;
      // Split chained arrows: A --> B -->|ok| C
      // Arrows inside node labels are text, not graph edges.
      const edgeRe = /^(-->|-\.->|==>|---)\s*(?:\|([^|]+)\|)?\s*/;
      const parts = [];
      const ops = [];
      let last = 0, quoted = false, escaped = false, nesting = 0;
      for (let k = 0; k < line.length; k++) {
        if (escaped) { escaped = false; continue; }
        if (line[k] === '\\') { escaped = true; continue; }
        if (line[k] === '"') { quoted = !quoted; continue; }
        if (quoted) continue;
        if ('([{'.includes(line[k])) nesting++;
        if (')]}'.includes(line[k])) nesting = Math.max(0, nesting - 1);
        if (nesting) continue;
        const m = edgeRe.exec(line.slice(k));
        if (!m) continue;
        parts.push(line.slice(last, k).trim());
        ops.push({ style: m[1], label: (m[2] || '').trim() });
        last = k + m[0].length;
        k = last - 1;
      }
      if (!ops.length) {
        if (!ensureNode(line)) return null;
        continue;
      }
      parts.push(line.slice(last).trim());
      for (let i = 0; i < ops.length; i++) {
        const fromId = ensureNode(parts[i]);
        const toId = ensureNode(parts[i + 1]);
        if (fromId && toId) {
          edges.push({ from: fromId, to: toId, style: ops[i].style, label: ops[i].label });
          nodes.get(fromId).out.push(toId);
          nodes.get(toId).inDeg += 1;
        } else return null;
      }
    }
    if (!nodes.size || nodes.size > 100 || edges.length > 200) return null;
    if ([...nodes.values()].some(n => n.label.length > 216) || edges.some(e => e.label.length > 120)) return null;

    // Breadth-first ranks keep a cycle's entry before its descendants. Revising
    // ranks on back edges makes a retry node drift to the far side of the graph.
    const layer = new Map();
    const roots = [...nodes.values()].filter(n => n.inDeg === 0).map(n => n.id);
    for (const seed of [...roots, ...nodes.keys()]) {
      if (layer.has(seed)) continue;
      const queue = [seed]; layer.set(seed, 0);
      for (let head = 0; head < queue.length; head++) {
        const id = queue[head];
        for (const next of nodes.get(id).out) {
          if (layer.has(next)) continue;
          layer.set(next, layer.get(id) + 1); queue.push(next);
        }
      }
    }

    const groups = new Map();
    for (const [id, l] of layer.entries()) {
      if (!groups.has(l)) groups.set(l, []);
      groups.get(l).push(nodes.get(id));
    }
    const maxLayer = Math.max(...groups.keys());
    const minBoxW = 148, maxBoxW = 248, boxH = 52, gapX = 96, gapY = 74, pad = 42;
    const displayLabelFor = lbl => {
      return String(lbl || '').trim();
    };
    const widthForNode = node => {
      const dl = displayLabelFor(node.label);
      const base = Math.max(minBoxW, Math.min(maxBoxW, Math.round(Math.max(...labelLines(dl).map(l => l.length)) * 8.6 + 38)));
      return node.shape === 'diamond' ? Math.min(maxBoxW, base + 22) : base;
    };

    // Compute per-layer max column widths so wide nodes never collide with edge labels
    const layerWidths = [];
    for (let l = 0; l <= maxLayer; l++) {
      const list = groups.get(l) || [];
      layerWidths[l] = list.reduce((m, n) => Math.max(m, widthForNode(n)), minBoxW);
    }
    const heightForNode = node => Math.max(node.shape === 'diamond' ? 80 : boxH, labelLines(node.label).length * 16 + 36);
    const colOffsets = [], rowOffsets = [];
    let accX = pad, accY = pad;
    for (let rank = 0; rank <= maxLayer; rank++) {
      const l = dir === 'RL' || dir === 'BT' ? (maxLayer - rank) : rank;
      colOffsets[rank] = accX;
      rowOffsets[rank] = accY;
      accX += (layerWidths[l] || minBoxW) + gapX;
      accY += Math.max(boxH, ...(groups.get(l) || []).map(heightForNode)) + gapY;
    }

    const coords = new Map();
    let maxW = 0, maxH = 0;
    for (let l = 0; l <= maxLayer; l++) {
      const list = groups.get(l) || [];
      const rank = dir === 'RL' || dir === 'BT' ? (maxLayer - l) : l;
      let vertRowX = pad, horizRowY = pad;
      list.forEach((node, idx) => {
        const w = widthForNode(node);
        const h = heightForNode(node);
        const cx = horiz ? colOffsets[rank] + (layerWidths[l] || w) / 2 : vertRowX + w / 2;
        const cy = horiz ? horizRowY + h / 2 : rowOffsets[rank] + h / 2;
        if (!horiz) vertRowX += w + gapX;
        else horizRowY += h + gapY;
        coords.set(node.id, { x: cx - w / 2, y: cy - h / 2, w, h, cx, cy, node, displayLabel: displayLabelFor(node.label) });
        maxW = Math.max(maxW, cx + w / 2 + pad);
        maxH = Math.max(maxH, cy + h / 2 + pad);
      });
    }

    const svgW = Math.max(520, Math.round(maxW) + (edges.some(e => e.from === e.to) ? 100 : 0));
    const svgH = Math.max(260, Math.round(maxH));
    const arrowId = `m-arrow-${++markerSeq}`;

    const edgeSvg = edges.map(e => {
      const a = coords.get(e.from), b = coords.get(e.to);
      if (!a || !b) return '';
      const x1 = horiz ? (a.cx <= b.cx ? a.x + a.w : a.x) : a.cx;
      const y1 = horiz ? a.cy : (a.cy <= b.cy ? a.y + a.h : a.y);
      const x2 = horiz ? (a.cx <= b.cx ? b.x : b.x + b.w) : b.cx;
      const y2 = horiz ? b.cy : (a.cy <= b.cy ? b.y : b.y + b.h);
      const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
      const self = e.from === e.to;
      const d = self ? `M ${a.x + a.w} ${a.cy - 12} C ${a.x + a.w + 80} ${a.cy - 60}, ${a.x + a.w + 80} ${a.cy + 60}, ${a.x + a.w} ${a.cy + 12}` : horiz
        ? `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`
        : `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
      const dash = e.style === '-.->' ? ' stroke-dasharray="6 5"' : '';
      const sw = e.style === '==>' ? '3.2' : '2';
      const marker = e.style === '---' ? '' : ` marker-end="url(#${arrowId})"`;
      const lbl = e.label
        ? `<text x="${self ? a.x + a.w + 45 : mx}" y="${self ? a.cy - 25 : my - 8}" text-anchor="middle" fill="${pal.edgeLblText}" font-size="11" font-family="system-ui, sans-serif">${textLines(e.label, self ? a.x + a.w + 45 : mx, self ? a.cy - 25 : my - 8, 22)}</text>`
        : '';
      return `<path d="${d}" fill="none" stroke="${pal.edge}" stroke-width="${sw}"${dash}${marker}/>${lbl}`;
    }).join('');

    const nodeSvg = [...coords.values()].map(({ x, y, w, h, cx, cy, node, displayLabel }) => {
      let shapeEl;
      if (node.shape === 'diamond') {
        shapeEl = `<polygon points="${cx},${y} ${x + w},${cy} ${cx},${y + h} ${x},${cy}" fill="${pal.nodeDiamondBg}" stroke="${pal.nodeDiamondBorder}" stroke-width="2.2"/>`;
      } else if (node.shape === 'cylinder') {
        shapeEl = `<path d="M ${x} ${y + 10} A ${w / 2} 10 0 0 1 ${x + w} ${y + 10} V ${y + h - 10} A ${w / 2} 10 0 0 1 ${x} ${y + h - 10} Z M ${x} ${y + 10} A ${w / 2} 10 0 0 0 ${x + w} ${y + 10}" fill="${pal.nodeRectBg}" stroke="${pal.nodeRectBorder}" stroke-width="2"/>`;
      } else if (node.shape === 'circle') {
        shapeEl = `<ellipse cx="${cx}" cy="${cy}" rx="${Math.round(w / 2)}" ry="${Math.round(h / 2)}" fill="${pal.nodeCircleBg}" stroke="${pal.nodeCircleBorder}" stroke-width="2.2"/>`;
      } else if (node.shape === 'stadium' || node.shape === 'round') {
        shapeEl = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${node.shape === 'stadium' ? h / 2 : 12}" fill="${pal.nodeRoundBg}" stroke="${pal.nodeRoundBorder}" stroke-width="2.2"/>`;
      } else {
        shapeEl = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="${pal.nodeRectBg}" stroke="${pal.nodeRectBorder}" stroke-width="2.2"/>`;
      }
      return `<g><title>${esc(node.label)}</title>${shapeEl}<text x="${cx}" y="${cy + 5}" text-anchor="middle" fill="${pal.text}" font-size="13" font-weight="600" font-family="system-ui, -apple-system, sans-serif">${textLines(displayLabel || node.label, cx, cy + 5)}</text></g>`;
    }).join('');

    return `<svg viewBox="0 0 ${svgW} ${svgH}" xmlns="http://www.w3.org/2000/svg"><title>Mermaid Flowchart</title><defs><marker id="${arrowId}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${pal.edge}"/></marker></defs><rect width="${svgW}" height="${svgH}" rx="16" fill="${pal.bg}"/>${edgeSvg}${nodeSvg}</svg>`;
  }

  function renderSequence(lines, pal) {
    const actors = [];
    const actorIndex = new Map();
    const actorLabels = new Map();
    const items = [];
    const validActor = id => /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(id);
    const addActor = (id, label) => {
      const cleanId = String(id || '').trim();
      const cleanLabel = String(label || cleanId).trim();
      if (!cleanId) return;
      if (!actorIndex.has(cleanId)) {
        actorIndex.set(cleanId, actors.length);
        actors.push(cleanId);
      }
      if (label || !actorLabels.has(cleanId)) actorLabels.set(cleanId, cleanLabel);
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('%%')) continue;
      const p = /^(?:participant|actor)\s+([^\s]+)(?:\s+as\s+(.+))?$/i.exec(line);
      if (p) { if (!validActor(p[1])) return null; addActor(p[1], p[2] || p[1]); continue; }
      const note = /^Note\s+(over|left\s+of|right\s+of)\s+([^:]+?)\s*:\s*(.*)$/i.exec(line);
      if (note) {
        const targets = note[2].split(',').map(s => s.trim()).filter(Boolean);
        if (!targets.length || targets.some(id => !validActor(id))) return null;
        targets.forEach(t => addActor(t));
        if (targets.length) items.push({ kind: 'note', pos: note[1].toLowerCase(), targets, text: note[3].trim() });
        continue;
      }
      const m = /^(.+?)\s*(-->>|->>|-->|->)\s*([^:]+?)\s*:\s*(.*)$/.exec(line);
      if (m) {
        const from = m[1].trim();
        const to = m[3].trim();
        if (validActor(from) && validActor(to)) {
          addActor(from); addActor(to);
          items.push({ kind: 'msg', from, arrow: m[2], to, text: m[4].trim() });
        } else return null;
      } else return null;
    }
    if (!actors.length || actors.length > 20 || items.length > 120 ||
        [...actorLabels.values(), ...items.map(i => i.text)].some(s => s.length > 216)) return null;

    const colW = 220, padX = 50, topY = 34, boxW = 160;
    const boxH = Math.max(40, ...[...actorLabels.values()].map(s => labelLines(s, 18).length * 16 + 24));
    const stepY = Math.max(64, ...items.map(i => labelLines(i.text, 25).length * 16 + 40));
    const svgW = Math.max(520, padX * 2 + (actors.length - 1) * colW + boxW + (items.some(i => i.from === i.to) ? 260 : 0));
    const svgH = Math.max(240, topY + boxH + (items.length + 1) * stepY + 34);
    const xOf = name => padX + boxW / 2 + actorIndex.get(name) * colW;

    const lifelines = actors.map(a => {
      const cx = xOf(a);
      const label = actorLabels.get(a) || a;
      return `<line x1="${cx}" y1="${topY + boxH}" x2="${cx}" y2="${svgH - 28}" stroke="${pal.lifeline}" stroke-width="2" stroke-dasharray="6 5"/><rect x="${cx - boxW / 2}" y="${topY}" width="${boxW}" height="${boxH}" rx="10" fill="${pal.actorBg}" stroke="${pal.actorBorder}" stroke-width="2"/><text x="${cx}" y="${topY + boxH / 2 + 5}" text-anchor="middle" fill="${pal.actorText}" font-size="13.5" font-weight="600" font-family="system-ui, sans-serif">${textLines(label, cx, topY + boxH / 2 + 5, 18)}</text>`;
    }).join('');

    const seqArrowId = `s-arrow-${++markerSeq}`;
    const bodySvg = items.map((m, i) => {
      const y = topY + boxH + 38 + i * stepY;
      if (m.kind === 'note') {
        const xs = m.targets.map(t => xOf(t));
        const minX = Math.min(...xs), maxX = Math.max(...xs);
        const cx = m.pos.startsWith('left') ? minX - 78 : m.pos.startsWith('right') ? maxX + 78 : (minX + maxX) / 2;
        const w = Math.max(150, Math.min(340, m.text.length * 7.2 + 28));
        const x = Math.max(14, Math.min(svgW - w - 14, cx - w / 2));
        const h = labelLines(m.text, 25).length * 16 + 18;
        return `<rect x="${x}" y="${y - h / 2}" width="${w}" height="${h}" rx="8" fill="${pal.noteBg}" stroke="${pal.noteBorder}" stroke-width="1.5"/><text x="${x + w / 2}" y="${y + 4}" text-anchor="middle" fill="${pal.noteText}" font-size="12" font-weight="500" font-family="system-ui, sans-serif">${textLines(m.text, x + w / 2, y + 4, 25)}</text>`;
      }
      const x1 = xOf(m.from), x2 = xOf(m.to);
      const dash = m.arrow.startsWith('--') ? ' stroke-dasharray="6 4"' : '';
      if (m.from === m.to) {
        const loopW = 46, loopH = 22;
        return `<path d="M ${x1} ${y - 8} H ${x1 + loopW} V ${y + loopH - 8} H ${x1 + 4}" fill="none" stroke="${pal.edge}" stroke-width="2.2"${dash} marker-end="url(#${seqArrowId})"/><text x="${x1 + loopW + 8}" y="${y + 6}" text-anchor="start" fill="${pal.msgText}" font-size="12.5" font-family="system-ui, sans-serif">${textLines(m.text, x1 + loopW + 8, y + 6, 25)}</text>`;
      }
      const mx = (x1 + x2) / 2;
      return `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${pal.edge}" stroke-width="2.2"${dash} marker-end="url(#${seqArrowId})"/><text x="${mx}" y="${y - 9}" text-anchor="middle" fill="${pal.msgText}" font-size="12.5" font-family="system-ui, sans-serif">${textLines(m.text, mx, y - 10 - (labelLines(m.text, 25).length - 1) * 8, 25)}</text>`;
    }).join('');

    return `<svg viewBox="0 0 ${svgW} ${svgH}" xmlns="http://www.w3.org/2000/svg"><title>Mermaid Sequence Diagram</title><defs><marker id="${seqArrowId}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${pal.edge}"/></marker></defs><rect width="${svgW}" height="${svgH}" rx="16" fill="${pal.bg}"/>${lifelines}${bodySvg}</svg>`;
  }

  function renderStateDiagram(lines, pal) {
    const converted = [];
    let prefix = '__g0d_pseudostate';
    while (lines.some(line => line.includes(prefix))) prefix += '_';
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('%%')) continue;
      const m = /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.*))?$/.exec(line);
      if (m) {
        const a = m[1] === '[*]' ? `${prefix}_start((Initial))` : `${m[1]}(${m[1]})`;
        const b = m[2] === '[*]' ? `${prefix}_end((Final))` : `${m[2]}(${m[2]})`;
        converted.push(m[3] ? `${a} -->|${m[3].trim()}| ${b}` : `${a} --> ${b}`);
      } else return null;
    }
    return converted.length ? renderFlowchart(converted, 'LR', pal) : null;
  }

  function renderPie(lines, pal) {
    let title = 'Pie chart';
    const slices = [];
    for (const line of lines) {
      if (/^title\s+/.test(line)) { title = line.slice(6).trim(); continue; }
      const m = /^"([^"\n]+)"\s*:\s*(\d+(?:\.\d+)?)$/.exec(line);
      if (!m || m[1].length > 120 || !Number.isFinite(Number(m[2]))) return null;
      slices.push({ label: m[1], value: Number(m[2]) });
    }
    const total = slices.reduce((sum, s) => sum + s.value, 0);
    if (!total || !Number.isFinite(total) || slices.length > 20 || title.length > 120) return null;
    const colors = [pal.edge, pal.nodeDiamondBorder, pal.nodeRoundBorder, pal.noteBorder, pal.nodeRectBorder];
    let angle = -Math.PI / 2, legendY = 80;
    const shapes = [], legend = [];
    for (const [i, slice] of slices.entries()) {
      const delta = slice.value / total * Math.PI * 2, next = angle + delta, color = colors[i % colors.length];
      const x1 = 145 + 112 * Math.cos(angle), y1 = 175 + 112 * Math.sin(angle);
      const x2 = 145 + 112 * Math.cos(next), y2 = 175 + 112 * Math.sin(next);
      if (slice.value === total) shapes.push(`<circle cx="145" cy="175" r="112" fill="${color}"/>`);
      else if (slice.value) shapes.push(`<path d="M 145 175 L ${x1} ${y1} A 112 112 0 ${delta > Math.PI ? 1 : 0} 1 ${x2} ${y2} Z" fill="${color}" stroke="${pal.bg}" stroke-width="2"><title>${esc(slice.label)}: ${slice.value}</title></path>`);
      const label = `${i + 1}. ${slice.label}: ${slice.value} (${(slice.value / total * 100).toFixed(1)}%)`;
      const height = labelLines(label, 36).length * 16 + 18;
      legend.push(`<rect x="285" y="${legendY - 10}" width="12" height="12" fill="${color}"/><text x="310" y="${legendY}" fill="${pal.text}" font-size="13" font-family="system-ui, sans-serif">${textLines(label, 310, legendY + (labelLines(label, 36).length - 1) * 8, 36)}</text>`);
      legendY += height; angle = next;
    }
    return `<svg viewBox="0 0 640 ${Math.max(330, legendY + 24)}" xmlns="http://www.w3.org/2000/svg"><title>${esc(title)}</title><rect width="640" height="100%" rx="16" fill="${pal.bg}"/><text x="24" y="30" fill="${pal.text}" font-family="system-ui, sans-serif" font-size="16">${textLines(title, 24, 30, 64)}</text>${shapes.join('')}${legend.join('')}</svg>`;
  }

  function renderMermaidToSvg(code, opts = {}) {
    const source = String(code || '');
    if (source.length > 24000) return null;
    const lines = statements(source);
    if (!lines?.length || lines.length > 300) return null;
    const pal = paletteFor(opts.theme);
    const head = lines[0];
    const body = lines.slice(1);
    const flow = /^(?:flowchart|graph)(?:\s+(TD|TB|LR|RL|BT))?$/i.exec(head);
    let svg = null;
    if (flow) svg = renderFlowchart(body, flow[1] || 'TD', pal);
    else if (/^sequenceDiagram$/i.test(head)) svg = renderSequence(body, pal);
    else if (/^stateDiagram(?:-v2)?$/i.test(head)) svg = renderStateDiagram(body, pal);
    else if (/^pie(?:\s+showData)?(?:\s+title\s+.+)?$/i.test(head)) {
      const title = /\btitle\s+(.+)$/.exec(head);
      svg = renderPie(title ? ['title ' + title[1], ...body] : body, pal);
    }
    if (!svg) return null;
    // Intrinsic dimensions keep text legible; the enclosing region scrolls.
    return svg.replace(/<svg viewBox="0 0 (\d+) (\d+)"/, '<svg width="$1" height="$2" role="img" viewBox="0 0 $1 $2"');
  }

  window.renderMermaidToSvg = renderMermaidToSvg;
})();
