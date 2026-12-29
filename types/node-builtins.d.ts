declare const process: {
  argv: string[];
  env: Record<string, string | undefined>;
  pid: number;
  arch: string;
  getuid?(): number;
  execPath: string;
  platform: string;
  exitCode?: number;
  cwd(): string;
  uptime(): number;
  exit(code?: number): never;
  kill(pid: number, signal?: string | number): boolean;
  stdin: any;
  stdout: any;
  stderr: any;
  on(event: string, listener: (...args: any[]) => void): any;
  once(event: string, listener: (...args: any[]) => void): any;
  off(event: string, listener: (...args: any[]) => void): any;
};

declare function setImmediate(callback: () => void): unknown;

declare module 'node:fs' {
  export const constants: any;
  export function accessSync(p: string, mode?: number): void;
  export function existsSync(p: string): boolean;
  export function lstatSync(p: string): any;
  export function openSync(path: string, flags: string | number, mode?: number): number;
  export function fsyncSync(fd: number): void;
  export function renameSync(source: string, destination: string): void;
  export function unlinkSync(path: string): void;
  export function chmodSync(path: string, mode: number): void;
  export function fstatSync(fd: number): { size: number; isFile(): boolean };
  export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number;
  export function closeSync(fd: number): void;
  export function statSync(p: string): any;
  export function realpathSync(p: string): string;
  export namespace realpathSync { function native(path: string): string; }
  export function readFileSync(p: string | URL, enc?: string): any;
  export function readdirSync(path: string): string[];
  export function readdirSync(path: string, options: { withFileTypes: true }): Array<{
    name: string; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean;
  }>;
  export function mkdirSync(p: string, opts?: any): any;
  export function rmSync(p: string, opts?: any): void;
  export function appendFileSync(p: string, data: string): void;
  export function writeFileSync(p: string | number, data: any, enc?: any): void;
  export const promises: any;
}
declare module 'node:os' {
  const os: { homedir(): string; tmpdir(): string; platform(): string; arch(): string };
  export default os;
  export function homedir(): string;
  export function tmpdir(): string;
}
declare module 'node:path' {
  const path: any;
  export default path;
  export function join(...p: string[]): string;
  export function resolve(...p: string[]): string;
  export function dirname(p: string): string;
  export function basename(p: string): string;
  export function isAbsolute(p: string): boolean;
}
declare module 'node:url' {
  export function pathToFileURL(path: string): URL;
  export function fileURLToPath(u: string | URL): string;
}
declare module 'node:crypto' {
  export function randomBytes(size: number): any;
  export function randomUUID(): string;
  export function createHash(alg: string): any;
}
declare module 'node:child_process' {
  export function execFile(...args: any[]): any;
  export function spawn(cmd: string, args?: string[], opts?: any): any;
  export function execFile(cmd: string, args?: string[], opts?: any, cb?: any): any;
  export function execFileSync(cmd: string, args?: string[], opts?: any): any;
}
declare const Buffer: any;
declare module 'node:os' { const os: any; export default os; }
declare module 'node:http' { const http: any; export default http; }
declare module 'node:net' { const net: any; export default net; }
declare module 'node:dns/promises' { export function lookup(...args: any[]): Promise<any>; }
declare module 'node:fs/promises' { export function chmod(...args: any[]): Promise<void>; }
declare module 'node:string_decoder' {
  export class StringDecoder { constructor(encoding?: string); write(buffer: any): string; end(): string; }
}

declare module 'node:timers' {
  interface Timer { unref(): this }
  export function setTimeout(callback: (value?: undefined) => void, delay?: number): Timer;
  export function clearTimeout(timer?: Timer): void;
  export function setInterval(callback: () => void, delay?: number): Timer;
  export function clearInterval(timer?: Timer): void;
}
declare module 'node:https' {
  import http from 'node:http';
  export default http;
}
declare module 'node:zlib' {
  interface DecodedBuffer extends Uint8Array { toString(encoding?: string): string }
  type Decoder = (data: Uint8Array, options?: { maxOutputLength?: number, finishFlush?: number }) => DecodedBuffer;
  const zlib: {
    constants: { Z_SYNC_FLUSH: number, BROTLI_OPERATION_FLUSH: number };
    inflateSync: Decoder; inflateRawSync: Decoder; gunzipSync: Decoder; brotliDecompressSync: Decoder;
  };
  export default zlib;
}
declare module 'node:worker_threads' {
  export const isMainThread: boolean;
  export const workerData: unknown;
  export const parentPort: { postMessage(message: unknown): void } | null;
  export class Worker {
    constructor(url: URL, options: {
      workerData: unknown, execArgv: string[], resourceLimits: { maxOldGenerationSizeMb: number, stackSizeMb: number }
    });
    once(event: 'error', callback: (error: Error) => void): this;
    once(event: 'exit', callback: (code: number) => void): this;
    once(event: 'message', callback: (message: { error?: { code: string, message: string }, result?: unknown }) => void): this;
    terminate(): Promise<number>;
  }
}
