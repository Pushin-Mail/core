import { buildEmailTitle, buildFooterLines, buildMetadataLines, composeBoundedMessage, truncateText } from "../core/notification-format.js";
import { hasExplicitPriority, isCorePriorityPayload, mapCorePriorityForChannel } from "./priority.js";

export async function sendPushover(target, payloadInput) {
  const token = target.token || target.appToken;
  const user = target.user || target.userKey;
  if (!token) throw new Error("pushover: app token is required");
  if (!user) throw new Error("pushover: user key is required");

  const { title, message, sound, priority, summarized } = payloadInput;
  const isFull = summarized === false;

  const resolvedPriority = hasExplicitPriority(target.priority)
    ? (Number.isFinite(Number(target.priority)) ? Math.max(-2, Math.min(2, Math.trunc(Number(target.priority)))) : 0)
    : (isCorePriorityPayload(payloadInput)
      ? mapCorePriorityForChannel("pushover", payloadInput.triagePriority ?? priority)
      : (Number.isFinite(Number(priority)) ? Math.max(-2, Math.min(2, Math.trunc(Number(priority)))) : 0));

  const body = {
    token,
    user,
    title: isFull ? buildEmailTitle(payloadInput, 250) : truncateText(title || "Email Alert", 250),
    message: isFull
      ? composeBoundedMessage({
        header: buildMetadataLines(payloadInput).join("\n"),
        body: payloadInput.body ?? message,
        footer: buildFooterLines(payloadInput).join("\n"),
        maxLength: 1024
      })
      : truncateText(String(message || title || "Email Alert"), 1024),
    sound: target.sound || sound || "pushover",
    priority: resolvedPriority
  };

  if (target.device) body.device = target.device;
  if (target.url) body.url = target.url;
  if (target.urlTitle) body.url_title = target.urlTitle;
  if (body.priority === 2) {
    body.retry = Number(target.retry) || 60;
    body.expire = Number(target.expire) || 3600;
  }

  const response = await fetch("https://api.pushover.net/1/messages.json", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok || data.status !== 1) {
    throw new Error(`Pushover error: ${JSON.stringify(data)}`);
  }
  return data?.request ? { request: data.request } : data;
}
