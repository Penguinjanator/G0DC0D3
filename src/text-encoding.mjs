// Text files from before UTF-8 are still common: exports from tills, accounting
// packages, old spreadsheets. Read them as Windows-1252, a superset of Latin-1,
// and write them back byte for byte in the same encoding.
const LEGACY = 'windows-1252';
const decoder = new TextDecoder(LEGACY);
const toByte = new Map(Array.from({ length: 256 }, (_, byte) => [decoder.decode(Uint8Array.of(byte)), byte]));

/** The text and its encoding, or null for binary content. */
export function decodeAnyText(bytes) {
  // Windows calls this "Unicode text". The first two bytes say which way round it is.
  const wide = bytes.length % 2 ? '' : bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : '';
  if (wide) {
    const text = new TextDecoder(wide, { ignoreBOM: true }).decode(bytes);
    if (!text.includes('\0') && encodeText(text, wide).equals(bytes)) return { text, encoding: wide };
  }
  if (bytes.includes(0)) return null;
  try { return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), encoding: 'utf-8' }; } catch { /* not UTF-8 */ }
  // Real text has no control characters beyond tab, line breaks, form feed and the old end-of-file mark.
  for (const byte of bytes) if (byte < 32 && ![9, 10, 12, 13, 26].includes(byte) || byte === 127) return null;
  return { text: decoder.decode(bytes), encoding: LEGACY };
}

/** Bytes for `text` in `encoding`, or null when a character does not exist there. */
export function encodeText(text, encoding) {
  if (encoding === 'utf-16le') return Buffer.from(text, 'utf16le');
  if (encoding === 'utf-16be') return Buffer.from(text, 'utf16le').swap16();
  if (encoding !== LEGACY) return Buffer.from(text);
  const out = [];
  for (const char of text) { const byte = toByte.get(char); if (byte === undefined) return null; out.push(byte); }
  return Buffer.from(out);
}
