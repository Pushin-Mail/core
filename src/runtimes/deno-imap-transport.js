import { createStreamImapTransport } from "./imap-framing.js";

export async function createDenoImapTransport(options = {}) {
  const { host, port = 993, tls = true, timeoutMs = 15000 } = options;
  const deno = globalThis.Deno;
  const dialFn = tls
    ? (options.connectTls || deno?.connectTls)
    : (options.connect || deno?.connect);
  if (typeof dialFn !== "function") {
    throw new Error("Deno TLS/TCP socket API is unavailable");
  }
  const conn = await dialFn({ hostname: host, port });
  const reader = conn.readable.getReader();
  const writer = conn.writable.getWriter();
  return createStreamImapTransport(reader, writer, async () => {
    try { reader.releaseLock(); } catch { void 0; }
    try { writer.releaseLock(); } catch { void 0; }
    try { conn.close(); } catch { void 0; }
  }, { timeoutMs });
}
