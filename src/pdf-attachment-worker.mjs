import { parentPort, workerData } from 'node:worker_threads';
import { extractPdfText } from './web-fetch.mjs';
import { attachmentLimits } from './attachment-limits.mjs';

try {
  const raw = Buffer.from(workerData.buffer, workerData.byteOffset, workerData.byteLength);
  parentPort.postMessage(extractPdfText(raw, attachmentLimits.messageChars));
} catch (error) {
  parentPort.postMessage({ error: error.message, code: error.code });
}
