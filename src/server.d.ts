import type { Env, StateStore } from "./types.js";

export declare function createFileStore(filePath: string): StateStore;

export declare function createNodeHandler(
  env?: Env,
  options?: { getHandler?: () => (request: Request, env: Env) => Promise<Response> }
): (req: any, res: any) => Promise<void>;

export declare function startNodeServer(options?: {
  port?: number;
  env?: Env;
  dataFile?: string;
  getHandler?: () => (request: Request, env: Env) => Promise<Response>;
}): Promise<any>;
