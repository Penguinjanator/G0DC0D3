import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

const src = await fs.readFile(new URL('../public/message-format.js', import.meta.url), 'utf8');
const ctx = vm.createContext({ URL });
vm.runInContext(src, ctx, { filename: 'public/message-format.js' });

test('bare and backtick URLs in chat messages auto-linkify cleanly without breaking markdown or XSS safety', () => {
  // Bare localhost URL in heading/prose gets preview link + direct external-browser pop icon
  const localHtml = ctx.messageInline("What's Live Right Now at http://127.0.0.1:8942/");
  assert.match(localHtml, /<a href="http:\/\/127\.0\.0\.1:8942\/" target="_blank" rel="noopener noreferrer" class="md-auto-link md-local-link"/);
  assert.match(localHtml, /class="md-ext-pop" data-open-external="1"/);

  // Bare localhost:PORT without scheme normalizes to http://
  const barePort = ctx.messageInline('Server up on localhost:3000/dashboard.');
  assert.match(barePort, /<a href="http:\/\/localhost:3000\/dashboard"[^>]*>localhost:3000\/dashboard<\/a>/);
  assert.ok(barePort.endsWith('</span>.'), 'trailing sentence period stays outside link');

  // Bare https URL trims trailing punctuation while keeping balanced parens
  const wiki = ctx.messageInline('See (https://en.wikipedia.org/wiki/Foo_(bar)), then https://github.com/elder-plinius/G0DC0D3.');
  assert.match(wiki, /\(<a href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)"[^>]*>https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)<\/a>\),/);
  assert.match(wiki, /<a href="https:\/\/github\.com\/elder-plinius\/G0DC0D3"[^>]*>https:\/\/github\.com\/elder-plinius\/G0DC0D3<\/a>\./);

  // Backtick-wrapped URLs become clickable code links
  const codeLocal = ctx.messageInline('Open `http://127.0.0.1:8666/index.html` now');
  assert.match(codeLocal, /<a href="http:\/\/127\.0\.0\.1:8666\/index\.html"[^>]*class="md-auto-link md-code-link md-local-link"[^>]*><code>http:\/\/127\.0\.0\.1:8666\/index\.html<\/code><\/a>/);
  assert.match(codeLocal, /data-open-external="1"/);

  const codeRemote = ctx.messageInline('Check `https://example.org/docs`');
  assert.match(codeRemote, /<a href="https:\/\/example\.org\/docs"[^>]*class="md-auto-link md-code-link"[^>]*><code>https:\/\/example\.org\/docs<\/code><\/a>/);

  // Ordinary inline code stays plain <code>
  assert.equal(ctx.messageInline('Run `npm test` and `src/app.mjs`'), 'Run <code>npm test</code> and <code>src/app.mjs</code>');

  // Unsafe schemes are never linkified (bare or backtick)
  for (const unsafe of ['javascript:alert(1)', '`javascript:alert(1)`', 'data:text/html,<svg>', '`data:text/html,hi`']) {
    assert.doesNotMatch(ctx.messageInline(unsafe), /<a\b/, `must not linkify ${unsafe}`);
  }

  // Does not double-wrap links already inside markdown link syntax
  const mdLink = ctx.messageInline('[http://127.0.0.1:8942/](http://127.0.0.1:8942/)');
  assert.equal((mdLink.match(/<a\b/g) || []).length, 1);
});
