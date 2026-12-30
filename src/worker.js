import { getOrInitToken } from "./core/config.js";
import { parseEmail } from "./core/parse-email.js";
import { runTriage } from "./core/triage.js";
import { invokeModel } from "./providers/cloudflare.js";
import { getSettings, saveSettings, dispatchNotifications, getNotificationTargets } from "./core/settings.js";
import { sendPushover } from "./notifiers/index.js";
import { handleRequest } from "./app.js";
import { notifyFailure, resolveDedupeStore } from "./routes/inbound.js";
import { ConversationBufferDO } from "./runtimes/cloudflare-do-buffer.js";
import { createCloudflareImapTransport } from "./runtimes/cloudflare-imap-transport.js";
import { runScheduledEmailSync } from "./core/email-sync.js";
import { EMAIL_SYNC_CRON, provisionWorkerCrons } from "./core/update-provision.js";
import { runScheduledUpdateCheck } from "./core/update-manager.js";

export { parseEmail, getOrInitToken, runTriage, invokeModel, getSettings, saveSettings, dispatchNotifications, getNotificationTargets, ConversationBufferDO };

function withWorkerTransports(env) {
  if (env?.IMAP_TRANSPORT_FACTORY) return env;
  return { ...env, IMAP_TRANSPORT_FACTORY: createCloudflareImapTransport };
}

export async function sendPushoverAlert(env, payload) {
  const targets = await getNotificationTargets(env);
  const pushoverTarget = targets?.find((t) => t.type === "pushover");
  if (!pushoverTarget) {
    console.log("No Pushover target configured");
    return;
  }
  return sendPushover(pushoverTarget, payload);
}

export default {
  async fetch(request, env, _ctx) {
    return handleRequest(request, withWorkerTransports(env));
  },

  async email(message, env, _ctx) {
    let sender = "Unknown Sender";
    let subject = "(No Subject)";
    try {
      const settings = await getSettings(env);
      const rawEmail = await new Response(message.raw).text();
      const parsed = await parseEmail(rawEmail, { maxBodyLength: settings.maxBodyLength });
      sender = parsed.from || "Unknown Sender";
      subject = parsed.subject || "(No Subject)";
      await runTriage(sender, subject, parsed.body || "", env, {
        settings,
        to: parsed.to,
        date: parsed.date,
        messageId: parsed.messageId,
        dedupeStore: resolveDedupeStore(env),
        dispatchNotifications
      });
    } catch (err) {
      console.error("Worker Execution Error:", err);
      try {
        await notifyFailure(env, sender, subject, err);
      } catch (pushErr) {
        console.error("Failed to send failure alert:", pushErr);
      }
      throw err;
    }
  },

  async scheduled(controller, env, _ctx) {
    const workerEnv = withWorkerTransports(env);
    try {
      await runScheduledEmailSync(workerEnv);
    } catch (err) {
      console.error("Scheduled email sync failed:", err);
    }
    await provisionWorkerCrons(workerEnv, { background: true, firedCron: controller?.cron });
    if (controller?.cron === EMAIL_SYNC_CRON) return;
    try {
      await runScheduledUpdateCheck(workerEnv, { respectCadence: true });
    } catch (err) {
      console.error("Scheduled auto-update failed:", err);
    }
  }
};
