declare module "node:http" {
  export function createServer(handler: (req: any, res: any) => any): {
    listen(port: number, cb?: () => void): any;
    listen(port: number, host: string, cb?: () => void): any;
    on(event: string, listener: (...args: any[]) => void): any;
    address(): any;
    close(cb?: () => void): any;
    closeAllConnections(): void;
  };
}

declare module "node:crypto" {
  export function createHash(algorithm: string): {
    update(data: any): { digest(encoding: string): string };
  };
  export function randomBytes(size: number): { toString(encoding: string): string };
}

declare module "node:fs" {
  export function readFileSync(path: string, encoding?: string): any;
  export function writeFileSync(path: string, data: any, options?: string | { encoding?: string; mode?: number; flag?: string }): void;
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function linkSync(existingPath: string, newPath: string): void;
  export function renameSync(oldPath: string, newPath: string): void;
  export function rmSync(path: string, options?: { force?: boolean }): void;
  export function readdirSync(path: string): string[];
}

declare module "node:path" {
  export function dirname(path: string): string;
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  const pathDefault: {
    dirname(path: string): string;
    join(...paths: string[]): string;
    resolve(...paths: string[]): string;
  };
  export default pathDefault;
}

declare module "node:url" {
  export function pathToFileURL(path: string): URL;
}

declare module "node:process" {
  interface ProcessLike {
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

declare module "node:net" {
  export function connect(options: any, cb?: () => void): any;
}

declare module "node:tls" {
  export function connect(options: any, cb?: () => void): any;
}

declare module "node:dns/promises" {
  export function resolveMx(domain: string): Promise<Array<{ exchange: string; priority: number }>>;
  export function resolveSrv(name: string): Promise<Array<{ name: string; port: number; priority: number; weight: number }>>;
}

declare module "cloudflare:sockets" {
  export function connect(
    address: string | { hostname: string; port: number },
    options?: { secureTransport?: "on" | "off" | "starttls"; allowHalfOpen?: boolean }
  ): {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
    opened: Promise<unknown>;
    close(): Promise<void>;
  };
}

declare module "telegram" {
  export class TelegramClient {
    constructor(session: any, apiId: number, apiHash: string, options?: any);
    start(options: any): Promise<void>;
    connect(): Promise<void>;
    disconnect(): Promise<void>;
    addEventHandler(handler: any, event?: any): void;
    session: { save(): string };
  }
  export const sessions: {
    StringSession: new (str?: string) => any;
  };
}
