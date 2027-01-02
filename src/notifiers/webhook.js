import { buildEmailTitle, buildFooterLines, buildMetadataLines, composeBoundedMessage } from "../core/notification-format.js";
import { corePriorityToLevel, hasExplicitPriority, isCorePriorityPayload, mapCorePriorityForChannel } from "./priority.js";

function parseHeaders(headers) {
  if (!headers) return {};
  if (typeof headers === "string") {
    try {
      const parsed = JSON.parse(headers);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof headers === "object" ? headers : {};
}

export async function sendWebhook(target, payloadInput) {
  const url = target.url || target.webhookUrl;
  if (!url) throw new Error("webhook: url is required");

  const { title, message, priority, accountType, reason, summary, sender, to, subject, body, date, summarized } = payloadInput;
  const isFull = summarized === false;
  const resolvedTitle = title || (isFull ? buildEmailTitle(payloadInput, 150) : "Email Alert");
  const resolvedMessage = message || (isFull
    ? composeBoundedMessage({
      header: buildMetadataLines(payloadInput).join("\n"),
      body: body ?? message,
      footer: buildFooterLines(payloadInput).join("\n")
    })
    : "");
  const headers = parseHeaders(target.headers);
  const isCorePriority = isCorePriorityPayload(payloadInput);
  const resolvedPriority = hasExplicitPriority(target.priority)
    ? target.priority
    : (isCorePriority
      ? mapCorePriorityForChannel("webhook", payloadInput.triagePriority ?? priority)
      : (priority !== undefined ? priority : 0));
  const payload = {
    title: resolvedTitle,
    message: resolvedMessage,
    priority: resolvedPriority,
    ...(isCorePriority ? {
      priority_scale: "core",
      priority_level: payloadInput.priorityLevel || corePriorityToLevel(payloadInput.triagePriority ?? priority)
    } : {}),
    account_type: accountType || undefined,
    reason: reason || undefined,
    summary: summary || undefined,
    sender: sender || undefined,
    to: to || undefined,
    subject: subject || undefined,
    body: body || undefined,
    date: date || undefined,
    summarized: summarized !== undefined ? Boolean(summarized) : undefined,
    timestamp: new Date().toISOString()
  };

  const res = await fetch(url, {
    method: String(target.method || "POST").toUpperCase(),
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error(`Webhook error (${res.status}): ${await res.text()}`);
}
