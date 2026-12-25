/**
 * Inject an HTML snippet (e.g. CSP meta or preview bridge script) immediately
 * inside the real <head> tag, skipping leading BOM/whitespace/comments/doctype
 * so an attacker-crafted `<!-- <head> -->` comment cannot hijack injection.
 */
export function injectIntoHtmlHead(html, snippet) {
  const src = String(html || '');
  const headMatch = /^(?:\uFEFF)?(?:[\s]|<!--[\s\S]*?-->|<!doctype\b[^>]*>|<html(?:\s[^>]*)?>)*<head(?:\s[^>]*)?>/i.exec(src);
  if (headMatch) return headMatch[0] + snippet + src.slice(headMatch[0].length);
  const htmlMatch = /^(?:\uFEFF)?(?:[\s]|<!--[\s\S]*?-->|<!doctype\b[^>]*>)*<html(?:\s[^>]*)?>/i.exec(src);
  if (htmlMatch) return htmlMatch[0] + '<head>' + snippet + '</head>' + src.slice(htmlMatch[0].length);
  return '<!doctype html><html><head><meta charset="utf-8">' + snippet + '</head><body>' + src + '</body></html>';
}
