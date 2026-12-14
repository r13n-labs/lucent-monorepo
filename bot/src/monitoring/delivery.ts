import type { MonitoringStore } from "./store.js";
import type { MonitoringConfig, Notification } from "./types.js";

export type DeliveryResult =
  | { state: "sent"; receipt: string }
  | { state: "pending" | "uncertain"; retryAfterMs: number };
export function notificationText(notification: Notification): string {
  const details = Object.entries(notification.details)
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join("\n");
  return `[Lucent ${notification.severity.toUpperCase()}] ${notification.summary}\n${notification.createdAt}\n${details}\nAlert ID: ${notification.id}`.slice(
    0,
    4000,
  );
}

/** A request timeout may have succeeded remotely. Never blindly retry an ambiguous send. */
export async function sendTelegram(
  notification: Notification,
  destination: NonNullable<MonitoringConfig["telegram"]>,
  timeoutMs: number,
  fetcher: typeof fetch = fetch,
): Promise<DeliveryResult> {
  try {
    const response = await fetcher(`https://api.telegram.org/bot${destination.token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        chat_id: destination.chatId,
        ...(destination.topicId === null ? {} : { message_thread_id: destination.topicId }),
        text: notificationText(notification),
        link_preview_options: { is_disabled: true },
      }),
    });
    const body = (await response.json()) as {
      ok?: unknown;
      error_code?: number;
      parameters?: { retry_after?: number };
      result?: { message_id?: unknown; chat?: { id?: unknown }; message_thread_id?: unknown };
    };
    if (
      body.ok === false &&
      typeof body.error_code === "number" &&
      body.error_code >= 400 &&
      body.error_code < 500
    ) {
      const seconds = body.parameters?.retry_after;
      return {
        state: "pending",
        retryAfterMs:
          typeof seconds === "number" && Number.isFinite(seconds)
            ? Math.min(86400000, Math.max(60000, seconds * 1000))
            : 60000,
      };
    }
    const receipt = body.result;
    if (
      response.ok &&
      body.ok === true &&
      Number.isSafeInteger(receipt?.message_id) &&
      String(receipt?.chat?.id) === destination.chatId &&
      (destination.topicId === null || receipt?.message_thread_id === destination.topicId)
    ) {
      return { state: "sent", receipt: `${destination.chatId}:${String(receipt!.message_id)}` };
    }
  } catch {
    // Do not log transport errors: these can include a token-bearing request URL.
  }
  return { state: "uncertain", retryAfterMs: 0 };
}

export async function drainOutbox(
  store: MonitoringStore,
  config: MonitoringConfig,
  now = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!config.telegram) return;
  const target = `${config.telegram.chatId}:${config.telegram.topicId ?? "general"}`;
  const ready = store.pendingDeliveries(now);
  for (const row of ready) {
    if (row.target !== null && row.target !== target) {
      store.updateDelivery(row.id, { state: "uncertain", receipt: "destination-changed" });
      continue;
    }
    store.updateDelivery(row.id, { state: "sending", attempts: row.attempts + 1, target });
    const result = await sendTelegram(
      row.notification,
      config.telegram,
      config.requestTimeoutMs,
      fetcher,
    );
    store.updateDelivery(
      row.id,
      result.state === "sent"
        ? { state: "sent", receipt: result.receipt }
        : {
            state: result.state,
            nextAttemptAt: new Date(now.getTime() + result.retryAfterMs).toISOString(),
          },
    );
    // A definite rejection (including 429) applies to the destination, so stop this batch.
    if (result.state === "pending") break;
  }
}
