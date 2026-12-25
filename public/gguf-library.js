'use strict';

/**
 * @typedef {{name: string, fileName: string, filePath: string, source: string,
 *   sizeGb: number | null, withinResourceBudget: boolean, unavailableReason?: string}} GgufModel
 * @param {{ggufModels: GgufModel[], running: boolean, activeModel?: {filePath: string}, limits?: {maxModelSizeGb: number}}} engine
 * @param {string} loadingGgufPath
 * @param {(value: unknown) => string} esc
 * @param {string} query
 * @param {boolean} expanded
 */
function renderGgufRows(engine, loadingGgufPath, esc, query, expanded) {
  const filter = query.trim().toLowerCase();
  const models = (engine?.ggufModels || []).filter(m => !filter || `${m.name} ${m.fileName}`.toLowerCase().includes(filter));
  const directEngineLimitGb = engine?.limits?.maxModelSizeGb;
  if (!models.length) return filter ? '<span class="loops-hw-sub" role="status">No matching models</span>' : '';
  const visible = expanded ? models : models.slice(0, 6);
  const count = filter ? `<span class="loops-hw-sub" role="status">Showing ${visible.length} of ${models.length} matches</span>` : '';
  return count + visible.map(m => {
    const isLoaded = engine?.running && engine?.activeModel?.filePath === m.filePath;
    const isLoading = loadingGgufPath === m.filePath;
    return `
      <div class="loops-gguf-row ${isLoaded ? 'is-loaded' : ''}">
        <div class="loops-gguf-meta">
          <strong>${esc(m.name)}</strong>
          <span class="loops-hw-sub">${m.sizeGb == null ? 'Size unavailable' : `${esc(m.sizeGb)} GB`} · ${m.source === 'lmstudio' ? 'LM Studio folder' : 'G0DM0D3 folder'}</span>
        </div>
        ${isLoaded
          ? '<span class="loops-pill is-ok">✓ Loaded</span>'
          : m.unavailableReason
            ? `<span class="loops-pill" title="${esc(m.unavailableReason)}">Incomplete shards</span>`
            : m.withinResourceBudget === false
              ? `<span class="loops-pill">Exceeds ${esc(directEngineLimitGb ?? 'local')} GB limit</span>`
              : `<button type="button" class="button button-secondary loops-mini-btn" data-loops-load-gguf="${esc(m.filePath)}" ${loadingGgufPath ? 'disabled' : ''}>${isLoading ? 'Loading…' : 'Load on GPU'}</button>`}
      </div>
    `;
  }).join('');
}
