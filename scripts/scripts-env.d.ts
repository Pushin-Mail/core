declare const process: {
  env: Record<string, string | undefined>;
  argv: string[];
  execPath: string;
  platform: string;
  exitCode?: number;
  cwd(): string;
  memoryUsage(): { rss: number; heapUsed: number };
  exit(code?: number): never;
  on(event: string, listener: (...args: any[]) => void): any;
  stdout: { write(chunk: string): boolean };
  stderr: { write(chunk: string): boolean };
};

declare const Buffer: {
  from(data: any, encoding?: string): { toString(encoding?: string): string };
};

interface ImportMeta {
  url: string;
}

declare module "node:child_process" {
  export function spawn(command: string, args: string[], options?: any): any;
  export function execFileSync(file: string, args?: string[], options?: any): string;
}

declare module "node:crypto" {
  export function randomBytes(size: number): { toString(encoding: string): string };
  export function createHash(algorithm: string): {
    update(data: any): { digest(encoding: string): string };
  };
  export function createPrivateKey(options: any): any;
  export function createPublicKey(key: any): { export(options: any): any };
}

declare module "node:fs" {
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function readFileSync(path: string, encoding?: string): any;
  export function writeFileSync(path: string, data: any, encoding?: string): void;
  export function mkdtempSync(prefix: string): string;
  export function renameSync(oldPath: string, newPath: string): void;
  export function readdirSync(path: string): string[];
  export function realpathSync(path: string): string;
  export function rmSync(path: string, options?: { force?: boolean; recursive?: boolean }): void;
}

declare module "node:os" {
  export function tmpdir(): string;
}

declare module "node:path" {
  export function join(...paths: string[]): string;
  export function basename(p: string): string;
  export function resolve(...paths: string[]): string;
  export function dirname(p: string): string;
  const pathDefault: {
    join(...paths: string[]): string;
    basename(p: string): string;
    resolve(...paths: string[]): string;
    dirname(p: string): string;
  };
  export default pathDefault;
}

declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(path: string);
    prepare(sql: string): {
      run(...params: any[]): any;
      get(...params: any[]): any;
      all(...params: any[]): any[];
    };
    exec(sql: string): void;
    close(): void;
  }
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
  export function pathToFileURL(path: string): URL;
}

declare module "node:readline" {
  export function createInterface(options: any): any;
}

declare module "node:stream" {
  export class Writable {
    constructor(options?: any);
  }
}

declare module "node:process" {
  interface ProcessLike {
    stdin: any;
    stdout: { write(chunk: string): boolean };
    pid: number;
    env: Record<string, string | undefined>;
    argv: string[];
    execPath: string;
    platform: string;
    cwd(): string;
    memoryUsage(): { rss: number; heapUsed: number };
    exit(code?: number): never;
    on(event: string, listener: (...args: any[]) => void): any;
  }
  const processDefault: ProcessLike;
  export default processDefault;
}

declare module "esbuild" {
  export function build(options: Record<string, any>): Promise<any>;
}
