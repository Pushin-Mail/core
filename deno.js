import { createDenoHandler } from "./src/runtimes/deno.js";

const deno = globalThis.Deno;
const kv = typeof deno?.openKv === "function" ? await deno.openKv() : null;
const handler = createDenoHandler({ kv, enableAutoUpdateCron: true });

export default { fetch: handler };
