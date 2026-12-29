import { concatBytes, findTaggedCompletionEnd } from "./imap-framing.js";

export async function createNodeImapTransport(options = {}) {
  const { host, port = 993, tls = true } = options;
  const socket = options.socket || await (async () => {
    const mod = tls ? await import("node:tls") : await import("node:net");
    return new Promise((resolve, reject) => {
      const conn = mod.connect({ host, port, ...(tls ? { servername: host } : {}) }, () => resolve(conn));
      conn.once("error", reject);
    });
  })();

  let rawBuffer = new Uint8Array(0);
  let waiter = null;
  let closedError = null;
  let queue = Promise.resolve();
  let idleSeq = 0;

  const failWaiter = (err) => {
    closedError = err;
    if (waiter) {
      const reject = waiter.reject;
      waiter = null;
      reject(err);
    }
  };

  const evaluateWaiter = () => {
    if (!waiter) return;
    const matched = waiter.check(rawBuffer);
    if (!matched) return;
    const slice = rawBuffer.subarray(0, matched.endByte);
    rawBuffer = rawBuffer.subarray(matched.endByte);
    const done = waiter.resolve;
    waiter = null;
    done({ slice, meta: matched });
  };

  socket.on("data", (chunk) => {
    const bytes = chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk));
    rawBuffer = concatBytes([rawBuffer, bytes]);
    evaluateWaiter();
  });
  socket.on("error", (err) => failWaiter(err instanceof Error ? err : new Error(String(err))));
  socket.on("close", () => failWaiter(new Error("IMAP socket closed")));

  const enqueue = (fn) => {
    const next = queue.then(() => fn(), () => fn());
    queue = next.then(() => undefined, () => undefined);
    return next;
  };

  const waitFor = (check) => {
    if (closedError) return Promise.reject(closedError);
    return new Promise((resolve, reject) => {
      waiter = { check, resolve, reject };
      evaluateWaiter();
    });
  };

  const sendCommand = (tag, command) => enqueue(async () => {
    socket.write(`${tag} ${command}\r\n`);
    const { slice, meta } = await waitFor((buf) => findTaggedCompletionEnd(buf, tag));
    const text = new TextDecoder("utf-8").decode(slice);
    if (meta.status === "NO" || meta.status === "BAD") {
      throw new Error(`IMAP command failed: ${text.trim()}`);
    }
    return text;
  });

  return {
    sendCommand,
    idle(timeoutMs = 60000, idleOptions = {}) {
      const signal = idleOptions?.signal;
      const doneTimeoutMs = Number(idleOptions?.doneTimeoutMs) > 0 ? Number(idleOptions.doneTimeoutMs) : 5000;
      return enqueue(async () => {
        if (signal?.aborted) return false;
        const tag = `IDLE${++idleSeq}`;
        socket.write(`${tag} IDLE\r\n`);
        const handshake = await new Promise((resolve, reject) => {
          let settled = false;
          const finish = (fn, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(hsTimer);
            signal?.removeEventListener("abort", onHsAbort);
            fn(val);
          };
          const onHsAbort = () => {
            waiter = null;
            socket.destroy?.();
            finish(resolve, { aborted: true });
          };
          const hsTimer = setTimeout(() => {
            waiter = null;
            socket.destroy?.();
            finish(reject, new Error("IMAP IDLE handshake timed out"));
          }, doneTimeoutMs);
          const hsHandle = Object(hsTimer);
          if (typeof hsHandle.unref === "function") hsHandle.unref();
          if (signal?.aborted) { onHsAbort(); return; }
          signal?.addEventListener("abort", onHsAbort, { once: true });
          waitFor((buf) => {
            const text = new TextDecoder("utf-8").decode(buf);
            const idx = text.indexOf("\r\n");
            if (idx === -1) return null;
            const firstLine = text.slice(0, idx);
            if (firstLine.startsWith("+")) {
              return { endByte: new TextEncoder().encode(firstLine + "\r\n").byteLength, ok: true };
            }
            const tagged = findTaggedCompletionEnd(buf, tag);
            if (tagged) return { endByte: tagged.endByte, ok: false, status: tagged.status };
            return null;
          }).then(
            (res) => finish(resolve, { aborted: false, meta: res.meta }),
            (err) => finish(reject, err)
          );
        });
        if (handshake.aborted) return false;
        if (!handshake.meta?.ok) {
          socket.destroy?.();
          throw new Error(`IMAP IDLE rejected by server (${handshake.meta?.status || "ERROR"})`);
        }

        let aborted = false;
        const woke = await new Promise((resolve, reject) => {
          let settled = false;
          const finish = (fn, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            fn(val);
          };
          const onAbort = () => {
            aborted = true;
            waiter = null;
            finish(resolve, false);
          };
          const timer = setTimeout(() => {
            waiter = null;
            finish(resolve, false);
          }, timeoutMs);
          const timerHandle = Object(timer);
          if (typeof timerHandle.unref === "function") timerHandle.unref();
          if (signal?.aborted) { onAbort(); return; }
          signal?.addEventListener("abort", onAbort, { once: true });
          waitFor((buf) => {
            const text = new TextDecoder("utf-8").decode(buf);
            const match = text.match(/^\* \d+ EXISTS\r\n/im);
            if (!match || match.index === undefined) return null;
            return { endByte: new TextEncoder().encode(text.slice(0, match.index + match[0].length)).byteLength };
          }).then(() => finish(resolve, true), (err) => finish(reject, err));
        });

        waiter = null;
        if (aborted) {
          socket.destroy?.();
          return false;
        }
        try {
          socket.write("DONE\r\n");
          await new Promise((resolve, reject) => {
            const doneTimer = setTimeout(() => {
              waiter = null;
              socket.destroy?.();
              reject(new Error("IMAP IDLE DONE timed out"));
            }, doneTimeoutMs);
            const handle = Object(doneTimer);
            if (typeof handle.unref === "function") handle.unref();
            waitFor((buf) => findTaggedCompletionEnd(buf, tag)).then(
              () => { clearTimeout(doneTimer); resolve(undefined); },
              (err) => { clearTimeout(doneTimer); reject(err); }
            );
          });
        } catch (err) {
          socket.destroy?.();
          if (!aborted) throw err;
        }
        return woke;
      });
    },
    close() {
      socket.end?.();
      socket.destroy?.();
    }
  };
}
