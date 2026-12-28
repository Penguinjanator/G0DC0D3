/* What is still missing when a model says it is done. Hard facts only: its own open steps, files that do not exist
 * or cannot open, and work it announced but did not do. A guess here would teach models to work around the check. */
import { promises as fs } from 'node:fs';
import path from 'node:path';

const EXT = 'docx?|xlsx?|pptx?|pdf|csv|tsv|md|txt|html?|json|ya?ml|toml|png|jpe?g|svg|gif|zip|py|[cm]?[jt]sx?|sh|sql|css|rb|go|rs|java|ipynb';
const FILE = new RegExp(`(?<![\\w@/.~-])((?:@artifacts/|\\./)?(?:[\\w-][\\w.-]*/)*[\\w-][\\w.-]*\\.(?:${EXT}))(?![\\w-]|\\.\\w|/)`, 'gi');
const LIBRARY = /^(?:node|next|vue|nuxt|express|react|three|d3|chart|socket|ember|backbone|alpine|p5|discord|moment|day|plotly|leaflet)\.(?:js|io)$/i;
const MAKE = /\b(?:write|create|make|generate|produce|build|draft|prepare|export|save|deliver|put|give me|send me|turn)\b/i;
const NOT_MAKE = /\b(?:read|reads|open|from|using|use|see|like|check|fix|look at|don['’]?t|do not|never|not|without|instead of|delete|remove|rename|sure|if|when|where|called with|based on|e\.g\.|such as|example)\b/i;
// "It should write chart.png" describes what a program does, not a file to hand over now.
const PROGRAM = /\b(?:it|script|program|command|tool|button|app|page|function|cli|endpoint|job|which|that)\s+(?:should |will |must |can |also |to |then )*$/i;
const CLAIM = /\b(?:saved|created|wrote|written|generated|exported|produced|built|ready|attached|delivered|here(?:['’]s| is| are)|(?:is|are|report|results?|numbers|summary) in)\b/i;
const NOT_CLAIM = /\b(?:not|n['’]t|no|never|without|delete|deleted|remove|removed|rename|renamed|if|would|could|can|will|should|to create|missing|run|running|once|after|when|unless|example)\b/i;
const EXCUSE = /\b(?:not (?:done|finished|started|created|made|written|complete)|(?:could|did|have|has|was|were|is|are)(?: not|n['’]t)|cannot|can['’]t|unable|blocked|skipped|left out|leaves? out|still (?:to do|open|missing|needs?)|remaining|remains|missing|need(?:s)? (?:your|you)|waiting (?:for|on))\b/i;
const FILLER = /\b(?:TODO|TBD|FIXME)\b[:\s-]*(?:fill|write|add|complete|insert|describe|finish)\b|\blorem ipsum\b|\[(?:insert|your|add|fill)\b[^\]\n]{0,60}\]|\b(?:content|text|details) (?:goes|go) here\b/i;
const TEMPLATE = /\b(?:template|placeholder|boilerplate|skeleton|stub|outline|lorem|scaffold)\b/i;
const PROMISE = /^(?:(?:next|now|then|first|after that)[,:]?\s+)?(?:I(?:['’]ll| will|['’]m going to| am going to)|let me)\s+(?:now |then |next |also )?(?!know\b|wait\b|be\b|leave\b|stop\b|not\b|need\b|keep\b|hold\b|explain why\b)[a-z]+/i;
const CONDITION = /\b(?:if|once|when|after you|unless|whenever|let me know|say the word|tell me|want me)\b/i;

const KINDS = [
  { label: 'a PDF', ask: 'pdf(?: file| report| document)?', ext: /\.pdf$/i },
  { label: 'a Word document', ask: 'word (?:doc(?:ument)?|file|report)|docx(?: file)?', ext: /\.docx?$/i },
  { label: 'a spreadsheet', ask: '(?:excel )?(?:spreadsheet|workbook)|excel (?:file|sheet)|xlsx(?: file)?', ext: /\.(?:xlsx?|csv|tsv|ods)$/i },
  { label: 'a slide deck', ask: '(?:slide ?deck|pitch deck|powerpoint(?: file| deck| presentation)?|pptx(?: file)?)', ext: /\.(?:pptx?|pdf|html?|key)$/i },
].map(kind => ({ ...kind, re: new RegExp(`\\b(?:(?:write|create|make|generate|produce|draft|prepare|give me|send me)(?: me| us)? (?:it |this |that |everything )?(?:up )?(?:as |into )?(?:a|an|one)(?: [\\w-]+){0,2} |(?:as|into) (?:a|an)(?: [\\w-]+){0,2} )(?:${kind.ask})\\b(?! (?:export|parser|reader|viewer|library|button|upload|importer|generator|feature|support))`, 'i') }));

const sentences = text => String(text || '').replace(/```[\s\S]*?```/g, ' ').split(/(?<=[.!?])\s+|\n+/).map(item => item.trim()).filter(Boolean);
const clean = name => name.replace(/^\.\//, '');

/** Files the user names as something to make. Quiet when a sentence could mean anything else. */
export function askedFiles(text) {
  const found = new Map();
  for (const sentence of sentences(text)) {
    for (const match of sentence.matchAll(FILE)) {
      const before = sentence.slice(0, match.index);
      // Only the words since the last clause break, or since the previous file in a list, decide what happens to this one.
      const clause = before.split(/[;:]|,?\s+(?:then|but)\s+/).at(-1), verb = [...clause.matchAll(new RegExp(MAKE, 'gi'))].at(-1);
      if (!verb || LIBRARY.test(match[1]) || NOT_MAKE.test(clause.slice(verb.index + verb[0].length)) || PROGRAM.test(clause.slice(0, verb.index)) || /\b(?:don['’]?t|do not|never|not)\s*$/i.test(clause.slice(0, verb.index))) continue;
      found.set(clean(match[1]).toLowerCase(), clean(match[1]));
    }
  }
  return [...found.values()].slice(0, 12);
}

/** Kinds of file the user plainly asks for, such as "as a PDF". */
export const askedKinds = text => KINDS.filter(kind => sentences(text).some(sentence => kind.re.test(sentence) && !/\b(?:don['’]?t|do not|not|never)\b/i.test(sentence)));

/** Files the reply says are there. */
export function claimedFiles(text) {
  const found = new Map();
  for (const sentence of sentences(text)) {
    if (!CLAIM.test(sentence) || NOT_CLAIM.test(sentence.replace(FILE, ' '))) continue;
    for (const match of sentence.matchAll(FILE)) if (!LIBRARY.test(match[1])) found.set(clean(match[1]).toLowerCase(), clean(match[1]));
  }
  return [...found.values()].slice(0, 12);
}

/** True when the reply stops on a promise, such as "Next, I will write the tests." */
export function endsOnPromise(text) {
  const last = sentences(text).at(-1) || '';
  return !last.endsWith('?') && !CONDITION.test(last) && PROMISE.test(last.replace(/^[-*\d.\s]+/, ''));
}

/** Why a finished file would not open, or null. */
export async function brokenFile(full) {
  const ext = path.extname(full).toLowerCase();
  let handle;
  try {
    handle = await fs.open(full, 'r');
    const { size } = await handle.stat();
    if (!size) return 'is empty';
    const head = Buffer.alloc(8);
    await handle.read(head, 0, 8, 0);
    const starts = text => head.subarray(0, text.length).equals(Buffer.from(text, 'latin1'));
    if (['.docx', '.xlsx', '.pptx', '.zip'].includes(ext) && !starts('PK')) return `is not a real ${ext} file, so it will not open`;
    if (ext === '.pdf' && !starts('%PDF')) return 'is not a real PDF, so it will not open';
    if (ext === '.png' && !starts('\x89PNG')) return 'is not a real PNG, so it will not open';
    if (ext === '.json' && size <= 5 * 1024 * 1024) { try { JSON.parse((await fs.readFile(full, 'utf8')).replace(/^\uFEFF/, '')); } catch { return 'is not valid JSON'; } }
    return null;
  } catch { return null; } finally { await handle?.close().catch(() => {}); }
}

const SKIP = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.tmp']);
/** Every file below these folders, or null when there are too many to be sure one is absent. */
export async function listFiles(roots, limit = 20_000) {
  const files = [], queue = roots.filter(Boolean).map(root => [root, root]);
  while (queue.length) {
    const [root, dir] = queue.shift();
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!SKIP.has(entry.name)) queue.push([root, full]); }
      else if (entry.isFile()) files.push({ full, rel: path.relative(root, full).split(path.sep).join('/') });
      if (files.length > limit) return null;
    }
  }
  return files;
}

const mentions = (reply, name) => String(reply || '').toLowerCase().includes(name.toLowerCase().split('/').at(-1));

/**
 * @param {{ request: string, reply: string, todos?: Array<{text?: string, status?: string}>, roots: string[], before?: Set<string> }} input
 * request: what the user asked since the last finished answer. before: files that were there at the start.
 * @returns {Promise<Array<{ kind: string, name: string, text: string }>>}
 */
export async function finishGaps({ request, reply, todos = [], roots, before = new Set() }) {
  const gaps = [], add = (kind, name, text) => { if (!gaps.some(gap => gap.name === name)) gaps.push({ kind, name, text }); };
  const excused = name => sentences(reply).some(sentence => mentions(sentence, name) && EXCUSE.test(sentence));
  const open = todos.filter(item => item?.status !== 'done');
  // Models often leave the step they just finished marked as running. One such step alone is not a gap.
  if (open.length > 1 || open[0]?.status === 'pending') for (const item of open) add('step', String(item.text || '').slice(0, 120), `Step still open: ${String(item.text || '').slice(0, 120)}`);

  const asked = askedFiles(request), claimed = claimedFiles(reply), kinds = askedKinds(request);
  if (asked.length || claimed.length || kinds.length) {
    const files = await listFiles(roots);
    if (files) {
      const find = name => {
        const wanted = name.toLowerCase().replace(/^@artifacts\//, '');
        return files.find(file => file.rel.toLowerCase() === wanted) || files.find(file => file.rel.toLowerCase().endsWith('/' + wanted)) || files.find(file => path.basename(file.rel).toLowerCase() === path.basename(wanted));
      };
      const delivered = new Set();
      for (const name of new Set([...asked, ...claimed])) {
        const file = find(name);
        if (file) delivered.add(file);
        else if (!excused(name)) add('missing', name, claimed.includes(name) ? `Your reply says ${name} is there, but no such file exists.` : `The user asked for ${name}, but no such file exists.`);
      }
      for (const kind of kinds) {
        const made = files.filter(file => kind.ext.test(file.rel) && !before.has(file.rel));
        if (made.length) for (const file of made.slice(0, 4)) delivered.add(file);
        else if (![...asked, ...claimed].some(name => kind.ext.test(name)) && !EXCUSE.test(reply)) add('missing', kind.label, `The user asked for ${kind.label}, but none was made.`);
      }
      for (const file of delivered) {
        if (before.has(file.rel) && !claimed.some(name => find(name) === file)) continue;
        const broken = excused(file.rel) ? null : await brokenFile(file.full);
        if (broken) add('broken', file.rel, `${file.rel} ${broken}.`);
        else if (/\.(?:md|txt|html?|csv)$/i.test(file.rel) && !before.has(file.rel) && !TEMPLATE.test(request) && !/\b(?:TODO|TBD|placeholder|blank|fill (?:it )?in|filled in)\b/i.test(reply)) {
          const filler = (await fs.readFile(file.full, 'utf8').catch(() => '')).slice(0, 400_000).match(FILLER)?.[0];
          if (filler) add('filler', file.rel, `${file.rel} still contains filler text: "${filler.slice(0, 80)}".`);
        }
      }
    }
  }
  if (!gaps.length && endsOnPromise(reply)) add('promise', 'announced step', `Your reply ends by announcing work instead of doing it: "${sentences(reply).at(-1).slice(0, 160)}"`);
  return gaps.slice(0, 10);
}

/** What the model is told. It may finish, correct its list, or say plainly why a part cannot be done. */
export const gapsForModel = gaps => `Not finished yet:\n${gaps.map(gap => '- ' + gap.text).join('\n')}\n`
  + 'Do what is missing now. If a step is already done, mark it done with task.todo. If a part cannot be done or is no longer wanted, say which and why in your last message. Then send the complete last message again.';

/** What the owner sees when a job ends with something still missing. */
export function gapsForOwner(gaps, todos = []) {
  if (!gaps?.length) return null;
  const done = todos.filter(item => item?.status === 'done').length;
  // A step that names the file already says it.
  const steps = gaps.filter(gap => gap.kind === 'step').map(gap => gap.name.toLowerCase());
  const list = gaps.filter(gap => gap.kind !== 'missing' || !steps.some(step => step.includes(gap.name.toLowerCase()))).map(gap => gap.kind === 'step' ? gap.name : gap.kind === 'missing' ? `${gap.name} was not made` : gap.kind === 'promise' ? 'the last step it announced was not done' : gap.text.replace(/\.$/, ''));
  return `Not everything is finished${todos.length && gaps.some(gap => gap.kind === 'step') ? ` (${done} of ${todos.length} steps done)` : ''}. Still open: ${list.slice(0, 5).join('; ')}${list.length > 5 ? `; and ${list.length - 5} more` : ''}.`;
}
