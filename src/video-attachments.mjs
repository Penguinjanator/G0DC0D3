import { execFile } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { attachmentLimits } from './attachment-limits.mjs';

const run = promisify(execFile);
const MiB = 1024 ** 2;
const videoTypes = new Map([
  ['video/mp4', 'mp4'], ['video/quicktime', 'mov'], ['video/webm', 'webm'], ['video/mpeg', 'mpeg'],
]);
const problem = (message, status = 422) => Object.assign(new Error(message), { status });
const tooLarge = () => problem('Choose a video up to 1 GB.', 413);
const cannotFit = () => problem('The full video won’t fit after compression. Try a shorter clip or export a smaller MP4.');
const unreadable = () => problem('Could not read this video. Try an H.264 MP4 with AAC audio.');

// Only local video containers. Never pass a client filename, URL or playlist to a decoder.
function container(header, ext) {
  const tag = header.toString('ascii', 4, 8);
  if (['mov','mp4'].includes(ext) && ['ftyp','moov','mdat','wide','free'].includes(tag)) return 'mov';
  if (ext === 'webm' && header.readUInt32BE(0) === 0x1a45dfa3) return 'matroska';
  if (ext === 'mpeg' && header.readUInt32BE(0) === 0x000001ba) return 'mpeg';
  throw unreadable();
}

async function findEncoder() {
  // Never search the project, current directory or a model-controlled PATH.
  const dirs = process.platform === 'win32' ? ['C:\\Program Files\\ffmpeg\\bin', 'C:\\ffmpeg\\bin'] :
    [path.join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  for (const dir of dirs) {
    const binary = path.join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    try { await fs.access(binary, constants.X_OK); return binary; } catch {}
  }
}

async function convert(source, output, format, signal, limit) {
  const cwd = path.dirname(source);
  const env = { HOME: cwd, TMPDIR: cwd, ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) };
  const options = { cwd, env, signal, timeout: 600000, windowsHide: true, killSignal: 'SIGKILL' };
  const native = process.platform === 'darwin' && format === 'mov';
  const ffmpeg = native ? null : await findEncoder();
  if (!native && !ffmpeg) throw problem('Large videos of this type need local FFmpeg. Try a smaller file or an MP4 on Mac.', 415);
  // Try the higher quality first. Never truncate a clip to meet the byte budget.
  const levels = native ? ['Preset960x540', 'PresetMediumQuality', 'PresetAppleM4VCellular', 'PresetLowQuality'] :
    [[960, 26], [640, 32], [320, 38]];
  for (const level of levels) {
    signal.throwIfAborted();
    const target = level === 'PresetAppleM4VCellular' ? path.join(cwd, 'compact.m4v') : output;
    const controller = new AbortController();
    const watch = setInterval(async () => {
      const size = (await fs.stat(target).catch(() => null))?.size;
      if (size > limit) controller.abort();
    }, 500);
    const attempt = { ...options, signal: AbortSignal.any([signal, controller.signal]) };
    try {
      if (native) {
        const exportVideo = (input, preset, dest) => run('/usr/bin/sandbox-exec',
          ['-p', '(version 1)(allow default)(deny network*)(deny file-read-data (subpath "/Users"))',
            '/usr/bin/avconvert', '--disableFastStart', '-s', input, '-p', preset, '-o', dest], attempt);
        await exportVideo(source, level, target);
        // The intermediate 400px preset only exports M4V. Rewrap without re-encoding.
        if (target !== output && (await fs.stat(target)).size <= limit) await exportVideo(target, 'PresetPassthrough', output);
      } else {
        const [scale, quality] = level;
        await run(ffmpeg, ['-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file', '-f', format, '-i', source,
          '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1',
          '-vf', 'scale=' + scale + ':' + scale + ':force_original_aspect_ratio=decrease:force_divisible_by=2',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', String(quality),
          '-c:a', 'aac', '-b:a', '64k', '-ac', '2', '-threads', '2', output], attempt);
      }
      const { size } = await fs.stat(output).catch(() => ({ size: 0 }));
      if (size > 0 && size <= limit) return;
    } catch {
      signal.throwIfAborted();
      if (!controller.signal.aborted) throw unreadable();
    } finally {
      clearInterval(watch);
      if (target !== output) await fs.rm(target, { force: true });
    }
    await fs.rm(output, { force: true });
  }
  throw cannotFit();
}

// The request body streams straight to a private scratch file. Only the bounded
// result enters the ordinary attachment path, chat history and provider request.
export async function prepareVideo(req, signal, encode = convert) {
  const type = req.headers['content-type']?.split(';')[0].trim();
  const ext = videoTypes.get(type);
  if (!ext) throw problem('Choose an MP4, MOV, MPEG or WebM video.', 415);
  const declared = Number(req.headers['content-length']);
  const maximum = attachmentLimits.videoMB * MiB;
  if (declared > maximum) throw tooLarge();
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-video-'));
  const source = path.join(dir, 'source.' + ext);
  const output = path.join(dir, 'compressed.mp4');
  const limit = attachmentLimits.clipMB * MiB;
  try {
    let size = 0;
    const header = Buffer.alloc(8);
    const file = await fs.open(source, 'wx', 0o600);
    try {
      for await (const chunk of req) {
        signal.throwIfAborted();
        if (size + chunk.length > maximum) throw tooLarge();
        if (size < header.length) chunk.copy(header, size, 0, header.length - size);
        size += chunk.length;
        await file.writeFile(chunk);
      }
    } finally {
      await file.close();
    }
    if (!size || (Number.isFinite(declared) && declared !== size)) throw problem('Incomplete video upload.', 400);
    signal.throwIfAborted();
    await encode(source, output, container(header, ext), signal, limit);
    signal.throwIfAborted();
    const { size: bytes } = await fs.stat(output);
    if (!bytes || bytes > limit) throw cannotFit();
    return { dataUrl: 'data:video/mp4;base64,' + await fs.readFile(output, 'base64'), bytes };
  } catch (error) {
    if (error.status || signal.aborted) throw error;
    throw problem(error.code === 'ENOSPC' ? 'Free up space to process this video.' : 'Could not prepare this video. Try a smaller MP4.');
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
