import { getErrorMessage } from "../core/errors.js";

export function resolvePublicOrigin(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const parsed = URL.canParse(raw) ? new URL(raw) : null;
  const isBareOrigin = parsed && parsed.pathname === "/" && !parsed.search && !parsed.hash && !parsed.username && !parsed.password;
  if (!isBareOrigin || !["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("PUBLIC_URL must be a full address without a path, such as https://mail.example.com");
  }
  return parsed.origin;
}

export function createPublicUrlHandler(handler, options = {}) {
  let reported = false;
  const publicOriginOf = (env) => {
    try {
      return resolvePublicOrigin(env?.PUBLIC_URL);
    } catch (err) {
      if (!reported) (options.logger || console).error(`Ignoring PUBLIC_URL: ${getErrorMessage(err)}`);
      reported = true;
      return "";
    }
  };
  return async (request, env) => {
    const publicOrigin = publicOriginOf(env);
    const url = new URL(request.url);
    if (!publicOrigin || url.origin === publicOrigin) return handler(request, env);
    return handler(new Request(`${publicOrigin}${url.pathname}${url.search}`, request), env);
  };
}
