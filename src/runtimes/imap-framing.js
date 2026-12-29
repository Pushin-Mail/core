export function concatBytes(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function findTaggedCompletionEnd(bytes, tag) {
  const text = new TextDecoder("utf-8").decode(bytes);
  const lines = text.split("\r\n");
  let skipBytes = 0;
  let cursor = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const lineByteLen = new TextEncoder().encode(line).byteLength + (i < lines.length - 1 ? 2 : 0);
    if (skipBytes > 0) {
      skipBytes -= lineByteLen;
      cursor += lineByteLen;
      continue;
    }
    const literalMatch = line.match(/\{(\d+)\}$/);
    if (literalMatch) {
      skipBytes = Number(literalMatch[1]);
      cursor += lineByteLen;
      continue;
    }
    const taggedRe = new RegExp(`^${tag}\\s+(OK|NO|BAD)(\\s|$)`, "i");
    const taggedMatch = i < lines.length - 1 ? line.match(taggedRe) : null;
    if (taggedMatch?.[1]) {
      return { endByte: cursor + lineByteLen, status: taggedMatch[1].toUpperCase() };
    }
    cursor += lineByteLen;
  }
  return null;
}

export function createStreamImapTransport(reader, writer, closeFn, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000;
  let rawBuffer = new Uint8Array(0);
  let closed = false;
  let queue = Promise.resolve();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8");

  const enqueue = (fn) => {
    const next = queue.then(() => fn(), () => fn());
    queue = next.then(() => undefined, () => undefined);
    return next;
  };

  const readUntilTag = async (tag) => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const matched = findTaggedCompletionEnd(rawBuffer, tag);
      if (matched) {
        const slice = rawBuffer.subarray(0, matched.endByte);
        rawBuffer = rawBuffer.subarray(matched.endByte);
        return { text: decoder.decode(slice), status: matched.status };
      }
      if (Date.now() > deadline) {
        throw new Error(`IMAP command timed out waiting for ${tag}`);
      }
      const { done, value } = await reader.read();
      if (done) {
        closed = true;
        throw new Error("IMAP connection closed unexpectedly");
      }
      if (value) {
        const bytes = value instanceof Uint8Array ? value : encoder.encode(String(value));
        rawBuffer = concatBytes([rawBuffer, bytes]);
      }
    }
  };

  return {
    sendCommand(tag, command) {
      return enqueue(async () => {
        if (closed) throw new Error("IMAP connection is closed");
        await writer.write(encoder.encode(`${tag} ${command}\r\n`));
        const { text, status } = await readUntilTag(tag);
        if (status === "NO" || status === "BAD") {
          throw new Error(`IMAP command failed: ${text.trim()}`);
        }
        return text;
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      await closeFn();
    }
  };
}
