import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TelegramBot } from "../src/liquidation/observability/telegram-bot.js";
import type { OperatorCommandService } from "../src/liquidation/services/operator-command-service.js";

afterEach(() => vi.unstubAllGlobals());

describe("Telegram branch selections", () => {
  it("uses byte-bounded, chat-scoped tokens without truncating the command or branch", async () => {
    const branch = "branch-" + "é".repeat(80);
    const command = "/trove " + "1".repeat(60);
    const handled: Array<[string, string]> = [];
    let callback = "";
    let polls = 0;
    let finish!: () => void;
    const answered = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const service = {
      handle: async (chat: string, text: string) => {
        handled.push([chat, text]);
        return handled.length === 1
          ? { text: "Choose a branch", branchChoices: [branch], pendingCommand: command }
          : { text: "done" };
      },
    } as unknown as OperatorCommandService;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, options: RequestInit) => {
        if (url.endsWith("/getUpdates")) {
          polls++;
          const result =
            polls === 1
              ? [{ update_id: 1, message: { chat: { id: 123 }, text: command } }]
              : polls === 2
                ? [
                    {
                      update_id: 2,
                      callback_query: {
                        id: "wrong-chat",
                        data: callback,
                        message: { chat: { id: 456 } },
                      },
                    },
                    {
                      update_id: 3,
                      callback_query: {
                        id: "correct-chat",
                        data: callback,
                        message: { chat: { id: 123 } },
                      },
                    },
                  ]
                : null;
          if (result) return new Response(JSON.stringify({ ok: true, result }));
          return new Promise<Response>((_resolve, reject) =>
            options.signal?.addEventListener("abort", () => reject(new Error("stopped")), {
              once: true,
            }),
          );
        }
        const body = JSON.parse(String(options.body));
        if (url.endsWith("/sendMessage") && body.reply_markup) {
          callback = body.reply_markup.inline_keyboard[0][0].callback_data;
          expect(Buffer.byteLength(callback)).toBeLessThanOrEqual(64);
        }
        if (url.endsWith("/answerCallbackQuery") && body.callback_query_id === "correct-chat")
          finish();
        return new Response("{}");
      }),
    );
    const app = Fastify({ logger: false });
    const bot = new TelegramBot("test-token", service, app.log);
    try {
      bot.start();
      await answered;
      expect(handled).toEqual([
        ["123", command],
        ["123", `/trove ${branch} ${"1".repeat(60)}`],
      ]);
    } finally {
      await bot.stop();
      await app.close();
    }
  });
});
