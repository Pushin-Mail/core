import { createStreamImapTransport } from "./imap-framing.js";

export async function createCloudflareImapTransport(options = {}) {
  const { host, port = 993, tls = true, timeoutMs = 15000 } = options;
  const connectFn = options.connect || (await import("cloudflare:sockets")).connect;
  const socket = connectFn(
    { hostname: host, port },
    { secureTransport: tls ? "on" : "off", allowHalfOpen: false }
  );
  if (socket.opened) await socket.opened;
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  return createStreamImapTransport(reader, writer, async () => {
    try { reader.releaseLock(); } catch { void 0; }
    try { writer.releaseLock(); } catch { void 0; }
    try { await socket.close(); } catch { void 0; }
  }, { timeoutMs });
}
