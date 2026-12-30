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

Your admin token is read from ADMIN_TOKEN, or asked for privately.`;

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

async function promptForToken() {
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const prompt = createInterface({ input: process.stdin, output: muted, terminal: true });
  process.stdout.write("Admin token: ");
  return new Promise((resolve) => {
    prompt.question("", (answer) => {
      prompt.close();
      process.stdout.write("\n");
      resolve(answer.trim());
    });
  });
}

function openBrowser(url) {
  const [command, args] = process.platform === "win32"
    ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => void 0);
  child.unref();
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
  const token = String(env.ADMIN_TOKEN || "").trim() || await (deps.promptForToken || promptForToken)();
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
