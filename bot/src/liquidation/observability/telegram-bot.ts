import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { FastifyBaseLogger } from "fastify";

import { describeFailure } from "../../shared/stellar/failure-description.js";
import type {
  CommandResult,
  OperatorCommandService,
} from "../services/operator-command-service.js";

type TelegramUpdate = {
  update_id: number;
  message?: { text?: string; chat: { id: number | string } };
  callback_query?: {
    id: string;
    data?: string;
    message?: { chat: { id: number | string } };
  };
};

export class TelegramBot {
  #offset = 0;
  readonly #callbacks = new Map<
    string,
    { chatId: string; command: string; branch: string; expiresAt: number }
  >();
  #stopped = true;
  #controller: AbortController | null = null;
  #loop: Promise<void> | null = null;

  constructor(
    private readonly token: string,
    private readonly commands: OperatorCommandService,
    private readonly logger: FastifyBaseLogger,
  ) {}

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#loop = this.#pollLoop();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#controller?.abort();
    await this.#loop;
    this.#loop = null;
  }

  async #pollLoop(): Promise<void> {
    while (!this.#stopped) {
      try {
        this.#controller = new AbortController();
        const response = await fetch(`https://api.telegram.org/bot${this.token}/getUpdates`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            offset: this.#offset,
            timeout: 25,
            allowed_updates: ["message", "callback_query"],
          }),
          signal: this.#controller.signal,
        });
        if (!response.ok) throw new Error(`Telegram polling returned HTTP ${response.status}`);
        const body = (await response.json()) as { ok?: boolean; result?: TelegramUpdate[] };
        if (!body.ok || !Array.isArray(body.result))
          throw new Error("Telegram returned an invalid update response");
        for (const update of body.result) {
          this.#offset = Math.max(this.#offset, update.update_id + 1);
          await this.#handle(update);
        }
      } catch (error) {
        if (this.#stopped) return;
        this.logger.warn(
          {
            component: "telegram-bot",
            error: describeFailure(error),
          },
          "optional Telegram bot polling failed",
        );
        await delay(2_000);
      } finally {
        this.#controller = null;
      }
    }
  }

  async #handle(update: TelegramUpdate): Promise<void> {
    if (update.message?.text !== undefined) {
      const chatId = String(update.message.chat.id);
      await this.#respond(chatId, update.message.text);
      return;
    }
    const callback = update.callback_query;
    if (!callback?.data || !callback.message) return;
    const chatId = String(callback.message.chat.id);
    this.#expireCallbacks();
    const pending = this.#callbacks.get(callback.data);
    if (!pending || pending.chatId !== chatId) {
      await this.#telegram("answerCallbackQuery", {
        callback_query_id: callback.id,
        text: "Branch selection expired; repeat the command.",
      });
      return;
    }
    this.#callbacks.delete(callback.data);
    const [command, ...args] = pending.command.split(" ");
    await this.#respond(chatId, [command, pending.branch, ...args].filter(Boolean).join(" "));
    await this.#telegram("answerCallbackQuery", { callback_query_id: callback.id });
  }

  async #respond(chatId: string, text: string): Promise<void> {
    try {
      const result = await this.commands.handle(chatId, text);
      await this.#sendResult(chatId, result);
    } catch (error) {
      this.logger.warn(
        {
          component: "telegram-bot",
          error: describeFailure(error),
        },
        "Telegram command failed",
      );
      await this.#telegram("sendMessage", {
        chat_id: chatId,
        text: "Command failed; inspect bot logs.",
      });
    }
  }

  async #sendResult(chatId: string, result: CommandResult): Promise<void> {
    const payload: Record<string, unknown> = { chat_id: chatId, text: result.text.slice(0, 4_096) };
    if (result.branchChoices && result.pendingCommand) {
      payload.reply_markup = {
        inline_keyboard: result.branchChoices.map((branch) => {
          this.#expireCallbacks();
          // Bounded, chat-scoped opaque tokens preserve arbitrary command and
          // branch lengths within Telegram's 64-byte callback-data limit.
          while (this.#callbacks.size >= 1_000)
            this.#callbacks.delete(this.#callbacks.keys().next().value!);
          const token = randomUUID();
          this.#callbacks.set(token, {
            chatId,
            command: result.pendingCommand!,
            branch,
            expiresAt: Date.now() + 300_000,
          });
          return [{ text: branch, callback_data: token }];
        }),
      };
    }
    await this.#telegram("sendMessage", payload);
  }

  #expireCallbacks(): void {
    const now = Date.now();
    for (const [token, pending] of this.#callbacks) {
      if (pending.expiresAt <= now) this.#callbacks.delete(token);
    }
  }

  async #telegram(method: string, body: Record<string, unknown>): Promise<void> {
    const response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Telegram ${method} returned HTTP ${response.status}`);
  }
}
