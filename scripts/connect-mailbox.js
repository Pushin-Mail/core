#!/usr/bin/env node
import { spawn } from "node:child_process";
import http from "node:http";
import process from "node:process";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

export const CONNECT_USAGE = `Usage: pushin-mail-core connect-outlook --server <url> [options]
       pushin-mail-core connect-fastmail --server <url> [options]

Sign in to Outlook, Microsoft 365, or Fastmail in this computer's browser and connect it to your server.
Fastmail offers no read-only sign-in, so it grants full mailbox access. Pushin Mail only reads mail.

Options:
  --server <url>       Your Pushin Mail server, such as https://mail.example.com
  --email <address>    Mailbox to sign in to
  --reconnect <id>     Reconnect an existing mailbox instead of adding one
  -h, --help           Show this help message

Your admin token is read from ADMIN_TOKEN, or asked for privately before opening your browser.`;

const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;
const PROVIDERS = {
  "connect-outlook": { name: "Microsoft", path: "ms_graph", signInUrl: "https://login.microsoftonline.com/", redirectUri: (port) => `http://localhost:${port}` },
  "connect-fastmail": { name: "Fastmail", path: "fastmail", signInUrl: "https://api.fastmail.com/oauth/authorize?", redirectUri: (port) => `http://127.0.0.1:${port}/` }
};
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const VALUE_FLAGS = { "--server": "server", "--email": "email", "--reconnect": "reconnect" };

export function isConnectCommand(command) {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, String(command));
}

export function parseConnectArgs(argv = []) {
  const options = { server: "", email: "", reconnect: "", help: false };
  for (let i = 0; i < argv.length; i++) {
    const raw = String(argv[i]);
    if (raw === "-h" || raw === "--help") {
      options.help = true;
      continue;
    }
    const eqIndex = raw.indexOf("=");
    const flag = eqIndex === -1 ? raw : raw.slice(0, eqIndex);
    if (!Object.prototype.hasOwnProperty.call(VALUE_FLAGS, flag)) throw new Error(`Unknown option: ${flag}`);
    const value = eqIndex === -1 ? String(argv[++i] || "") : raw.slice(eqIndex + 1);
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    options[VALUE_FLAGS[flag]] = value.trim();
  }
  return options;
}

export function normalizeServerOrigin(value) {
  let url;
  try {
    url = new URL(String(value || ""));
  } catch {
    throw new Error("--server must be a full URL, such as https://mail.example.com");
  }
  const isLocalHttp = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !isLocalHttp) {
    throw new Error("--server must use https:// so your admin token stays private.");
  }
  return url.origin;
}

export function normalizeAdminToken(value, expectedOrigin = "") {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  if (!/^https?:\/\//i.test(trimmed)) return trimmed;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("That does not look like a valid Admin URL or token. Paste your admin token instead.");
  }
  if (expectedOrigin && parsed.origin !== expectedOrigin) {
    throw new Error("That Admin URL is for a different server. Paste the admin token for this server.");
  }
  if (/^\/inbound(\/|$)/i.test(parsed.pathname)) {
    throw new Error("That looks like a webhook ingest URL, not an Admin URL. Paste your admin token instead.");
  }
  const token = String(parsed.searchParams.get("token") || "").trim();
  if (!token) {
    throw new Error("That URL does not include a ?token= value. Paste your admin token instead.");
  }
  return token;
}

export async function promptForToken(providerName = "your provider", io = {}) {
  const input = io.input || process.stdin;
  const output = io.output || process.stdout;
  const isTty = Boolean(input.isTTY);
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const prompt = createInterface({ input, output: muted, terminal: isTty });
  output.write(`Paste your Pushin Mail admin token (or Admin URL) and press Enter to open ${providerName} sign-in in your browser.\n`);
  output.write(isTty ? "Admin token (input hidden): " : "Admin token (or set ADMIN_TOKEN to keep input hidden): ");
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      prompt.close();
      output.write("\n");
      fn(value);
    };
    prompt.once("line", (answer) => finish(resolve, String(answer || "").trim()));
    prompt.once("SIGINT", () => finish(reject, new Error("Sign-in cancelled.")));
    prompt.once("close", () => finish(resolve, ""));
  });
}

export function buildOpenBrowserCommands(url, platform = process.platform) {
  let parsed;
  try {
    parsed = new URL(String(url || ""));
  } catch {
    throw new Error("Refusing to open an invalid sign-in address.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Refusing to open a non-HTTPS sign-in address.");
  }
  const target = parsed.toString();
  if (platform === "win32") {
    const script = `Start-Process -FilePath '${target.replaceAll("'", "''")}'`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    return [
      { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], options: { stdio: "ignore", detached: false, windowsHide: true } },
      { command: "rundll32.exe", args: ["url.dll,FileProtocolHandler", target], options: { stdio: "ignore", detached: true, windowsHide: true } }
    ];
  }
  return [{ command: platform === "darwin" ? "open" : "xdg-open", args: [target], options: { stdio: "ignore", detached: true } }];
}

export function openBrowser(url, spawnImpl = spawn, platform = process.platform) {
  const attempts = buildOpenBrowserCommands(url, platform);
  const launch = (index) => {
    const attempt = attempts[index];
    if (!attempt) return;
    let advanced = false;
    const next = () => {
      if (advanced) return;
      advanced = true;
      launch(index + 1);
    };
    let child;
    try {
      child = spawnImpl(attempt.command, attempt.args, attempt.options);
    } catch {
      next();
      return;
    }
    child?.on?.("error", next);
    if (index + 1 < attempts.length) {
      child?.on?.("exit", (code) => {
        if (code !== 0) next();
      });
    }
    if (typeof child?.unref === "function") child.unref();
  };
  launch(0);
}

function listenForRedirect(provider, timeoutMs) {
  let expectedState = "";
  let settle = { resolve(_result) {}, reject(_err) {} };
  const result = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  result.catch(() => void 0);
  const server = http.createServer((req, res) => {
    const [path, query = ""] = String(req.url || "/").split("?", 2);
    const params = new URL(`http://localhost/?${path === "/" ? query : ""}`).searchParams;
    const matches = Boolean(expectedState) && params.get("state") === expectedState;
    const failure = params.get("error_description") || params.get("error") || "";
    const received = params.get("code") || "";
    if (!matches || (!failure && !received)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
    res.once("close", () => {
      if (failure) settle.reject(new Error(`${provider.name} sign-in failed: ${failure}`));
      else settle.resolve({ code: received, issuer: params.get("iss") || "" });
    });
    res.end(failure ? "Sign-in did not finish. Return to your terminal." : "Signed in. You can close this tab and return to your terminal.");
  });
  const timer = setTimeout(() => settle.reject(new Error("Sign-in timed out. Run the command again.")), timeoutMs);
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({
      redirectUri: provider.redirectUri(server.address().port),
      waitForResult(state) {
        expectedState = state;
        return result;
      },
      close() {
        clearTimeout(timer);
        server.close();
        server.closeAllConnections();
      }
    }));
  });
}

async function postJson(fetchImpl, url, token, body) {
  const res = await fetchImpl(url, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json", "X-Admin-Token": token },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  let data;
  try {
    data = Object(JSON.parse(text));
  } catch {
    data = { error: text.slice(0, 200) };
  }
  if (!res.ok) throw new Error(data.error || `Server returned ${res.status}`);
  return data;
}

export async function runConnectMailbox(command, argv, deps = {}) {
  if (!isConnectCommand(command)) throw new Error(`Unknown command: ${command}`);
  const provider = PROVIDERS[command];
  const options = parseConnectArgs(argv);
  const log = deps.log || console.log;
  if (options.help) {
    log(CONNECT_USAGE);
    return { ok: true, help: true };
  }
  const origin = normalizeServerOrigin(options.server);
  const env = deps.env || process.env;
  const rawToken = String(env.ADMIN_TOKEN || "").trim() || await (deps.promptForToken || promptForToken)(provider.name);
  const token = normalizeAdminToken(rawToken, origin);
  if (!token) throw new Error("An admin token is required.");
  const fetchImpl = deps.fetch || globalThis.fetch;
  const listener = await listenForRedirect(provider, Number(deps.timeoutMs) || SIGN_IN_TIMEOUT_MS);
  try {
    const started = await postJson(fetchImpl, `${origin}/sources/oauth/${provider.path}/native/start`, token, {
      redirectUri: listener.redirectUri,
      email: options.email,
      reconnectAccountId: options.reconnect
    });
    if (!String(started.authorizeUrl || "").startsWith(provider.signInUrl)) {
      throw new Error("The server returned an unexpected sign-in address.");
    }
    log(`Opening ${provider.name} sign-in. If no browser appears, open:\n${started.authorizeUrl}`);
    const pendingResult = listener.waitForResult(String(started.state || ""));
    (deps.openBrowser || openBrowser)(started.authorizeUrl);
    const completed = await postJson(fetchImpl, `${origin}/sources/oauth/${provider.path}/native/complete`, token, {
      state: started.state,
      ...await pendingResult
    });
    log(`Connected ${completed.source?.email || "your mailbox"}.`);
    return { ok: true, source: completed.source };
  } finally {
    listener.close();
  }
}
