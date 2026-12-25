import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { prepareVideo } from '../src/video-attachments.mjs';
import { attachmentLimits, messageBytes } from '../src/attachment-limits.mjs';

const GiB = 1024 ** 3;
const source = Buffer.from('000000186674797069736f6d', 'hex');
const request = (data = source, type = 'video/mp4', length = data.length) =>
  Object.assign(Readable.from([data.subarray(0, 3), data.subarray(3)]),
    { headers: { 'content-type': type, 'content-length': length } });

test('one GiB applies only to video sources, not to inline media or chat bodies', async () => {
  assert.equal(attachmentLimits.videoMB * 1024 ** 2, GiB);
  assert.equal(attachmentLimits.clipMB, 24);
  assert.equal(messageBytes, 48 * 1024 ** 2);
  const signal = new AbortController().signal;
  const unexpected = async () => assert.fail('invalid input must not start the encoder');
  await assert.rejects(prepareVideo(request(source, 'video/mp4', GiB + 1), signal, unexpected), {status:413});
  await assert.rejects(prepareVideo(request(source, 'video/mp4', GiB), signal, unexpected), /Incomplete/);
  await assert.rejects(prepareVideo(request(source, 'audio/wav'), signal, unexpected), {status:415});
  await assert.rejects(prepareVideo(request(Buffer.from('#EXTM3U\n')), signal, unexpected), /Could not read/);
  await assert.rejects(prepareVideo(request(Buffer.alloc(0)), signal, unexpected), /Incomplete/);
});

test('local preparation preserves a bounded copy and removes scratch files after success, failure and cancellation', async () => {
  for (const action of ['ok', 'too large', 'cancel', 'error']) {
    const controller = new AbortController();
    let dir;
    const pending = prepareVideo(request(source, 'video/quicktime'), controller.signal, async (input, output, format, signal, limit) => {
      dir = path.dirname(input);
      assert.equal(path.dirname(output), dir);
      assert.equal(format, 'mov');
      assert.deepEqual(await fs.readFile(input), source);
      if (process.platform !== 'win32') assert.equal((await fs.stat(input)).mode & 0o077, 0);
      await fs.writeFile(output, Buffer.from('copy'));
      if (action === 'too large') await fs.truncate(output, limit + 1);
      if (action === 'cancel') controller.abort();
      if (action === 'error') throw new Error('conversion failed');
    });
    if (action === 'ok') assert.deepEqual(await pending, {dataUrl:'data:video/mp4;base64,Y29weQ==', bytes:4});
    else if (action === 'cancel') await assert.rejects(pending, {name:'AbortError'});
    else await assert.rejects(pending, action === 'error' ? /Could not prepare/ : /shorter clip/);
    assert.ok(dir);
    await assert.rejects(fs.access(dir), {code:'ENOENT'});
  }
});
