import type { AlertSink, OperationalAlert } from "./alert-sink.js";

function formatAlert(alert: OperationalAlert): string {
  const prefix = alert.recovery ? "RECOVERED" : alert.severity.toUpperCase();
  const branch = alert.branchId ? ` [${alert.branchId}]` : "";
  const fields = Object.entries(alert.fields ?? {})
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(" ");
  return `${prefix}${branch} ${alert.message}${fields ? `\n${fields}` : ""}`;
}

export class TelegramAlertSink implements AlertSink {
  constructor(
    private readonly token: string,
    private readonly chatId: string,
  ) {}

  async send(alert: OperationalAlert): Promise<void> {
    const response = await fetch(`https://api.telegram.org/bot${this.token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: this.chatId, text: formatAlert(alert) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Telegram alert returned HTTP ${response.status}`);
  }
}
