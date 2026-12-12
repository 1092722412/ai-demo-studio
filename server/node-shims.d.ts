// 本机无网络时的最小 Node.js 类型声明；仅覆盖后端编译所用 API。
declare module 'node:child_process' {
  export type ChildProcessWithoutNullStreams = any;
  export function spawn(command: string, args?: string[], options?: any): ChildProcessWithoutNullStreams;
  export function execFile(command: string, args: string[], options: any, callback: (error: Error | null, stdout: string, stderr: string) => void): ChildProcessWithoutNullStreams;
}

declare module 'node:crypto' {
  export function createHash(algorithm: string): {
    update(data: string | Uint8Array): any;
    digest(encoding: 'hex'): string;
  };
  export function randomUUID(): string;
}

declare module 'node:buffer' {
  export class Buffer extends Uint8Array {
    static from(value: string | Uint8Array, encoding?: string): Buffer;
    static concat(values: Uint8Array[]): Buffer;
    static byteLength(value: string, encoding?: string): number;
    toString(encoding?: string): string;
  }
}

declare module 'node:util' {
  export function isDeepStrictEqual(a: unknown, b: unknown): boolean;
}

declare module 'node:fs' {
  export const constants: { X_OK: number; R_OK: number };
  export function readFileSync(path: URL | string, encoding: 'utf8'): string;
  export function renameSync(from: string, to: string): void;
  export function unlinkSync(path: string): void;
  export function writeFileSync(path: string, data: string, options: { flag: string }): void;
  export function lstatSync(path: string, options: { throwIfNoEntry: false }): { size: number; isFile(): boolean; isDirectory(): boolean } | undefined;
  export function readdirSync(path: string): string[];
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): string | undefined;
  export function realpathSync(path: string): string;
  export function statSync(path: string): { size: number; isFile(): boolean };
}

declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }

  export class StatementSync {
    all(...values: unknown[]): unknown[];
    get(...values: unknown[]): unknown;
    run(...values: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  }
}

declare module 'node:fs/promises' {
  export function access(path: string, mode: number): Promise<void>;
  export function copyFile(from: string, to: string): Promise<void>;
  export function mkdir(path: string): Promise<void>;
  export function open(path: string, flags: string): Promise<{
    stat(): Promise<{ size: number }>;
    createReadStream(options?: { start?: number; end?: number }): unknown;
    read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
    close(): Promise<void>;
  }>;
  export function mkdtemp(prefix: string): Promise<string>;
  export function readFile(path: string, encoding: 'utf8'): Promise<string>;
  export function readFile(path: string): Promise<Uint8Array>;
  export function rename(from: string, to: string): Promise<void>;
  export function realpath(path: string): Promise<string>;
  export function rm(path: string, options?: any): Promise<void>;
  export function rmdir(path: string): Promise<void>;
  export function stat(path: string): Promise<{ size: number; isFile(): boolean; isDirectory(): boolean }>;
  export function writeFile(path: string, data: string | Uint8Array, options?: 'utf8' | { flag: string }): Promise<void>;
}

declare module 'node:dns/promises' {
  export function lookup(hostname: string): Promise<{ address: string; family: number }>;
}

declare module 'node:os' {
  export function tmpdir(): string;
}

declare module 'node:path' {
  export function basename(path: string): string;
  export function dirname(path: string): string;
  export function extname(path: string): string;
  export function isAbsolute(path: string): boolean;
  export function join(...paths: string[]): string;
  export function relative(from: string, to: string): string;
  export function resolve(...paths: string[]): string;
  export const sep: string;
  export const delimiter: string;
}

declare module 'node:url' {
  export function fileURLToPath(url: URL | string): string;
  export function pathToFileURL(path: string): URL;
}

declare const process: {
  readonly env: Record<string, string | undefined>;
  readonly execPath: string;
  readonly platform: string;
  readonly pid: number;
  readonly argv: string[];
  stdout: { write(data: string): boolean };
  stderr: { write(data: string): boolean };
  exitCode?: number;
  kill?(pid: number, signal?: string): void;
};
