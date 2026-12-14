import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { isAbsolute } from "node:path";

import { StrKey } from "@stellar/stellar-sdk";

export type UnixSocketSignerTransport = (input: {
  socketPath: string;
  timeoutMs: number;
  method: "GET" | "POST";
  path: string;
  body: Buffer;
  signal: AbortSignal;
}) => Promise<{ statusCode: number; body: Buffer }>;
export type UnixSocketSignerOptions = {
  publicKey: string;
  socketPath: string;
  timeoutMs: number;
  transport?: UnixSocketSignerTransport;
};
const MAX_RESPONSE_BYTES = 8 * 1_024;

function transport(error: (message: string) => Error): UnixSocketSignerTransport {
  return (input) =>
    new Promise((resolve, reject) => {
      let settled = false;
      const finish = (failure: Error | null, statusCode = 0, body = Buffer.alloc(0)): void => {
        if (settled) return;
        settled = true;
        if (failure) reject(failure);
        else resolve({ statusCode, body });
      };
      const outgoing = request(
        {
          socketPath: input.socketPath,
          method: input.method,
          path: input.path,
          signal: input.signal,
          timeout: input.timeoutMs,
          headers:
            input.body.length === 0
              ? { connection: "close" }
              : {
                  connection: "close",
                  "content-type": "application/json",
                  "content-length": String(input.body.length),
                },
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          let length = 0;
          incoming.on("data", (chunk: Buffer) => {
            length += chunk.length;
            if (length > MAX_RESPONSE_BYTES) {
              incoming.destroy();
              finish(error("external signer response exceeds the size limit"));
            } else chunks.push(Buffer.from(chunk));
          });
          incoming.on("end", () => finish(null, incoming.statusCode, Buffer.concat(chunks)));
          incoming.on("error", (failure) => finish(failure));
          incoming.on("aborted", () => finish(error("external signer response was interrupted")));
        },
      );
      outgoing.on("timeout", () => outgoing.destroy(error("external signer request timed out")));
      outgoing.on("error", (failure) => finish(failure));
      outgoing.end(input.body.length === 0 ? undefined : input.body);
    });
}

export class UnixSocketSigner<Intent> {
  readonly publicKey: string;
  constructor(
    private readonly options: UnixSocketSignerOptions,
    private readonly protocol: {
      maximumRequestBytes: number;
      assertIntent: (intent: Intent, publicKey: string, digest: Buffer) => void;
      error: (message: string) => Error;
    },
  ) {
    if (!StrKey.isValidEd25519PublicKey(options.publicKey))
      throw protocol.error("external signer public key is invalid");
    if (!isAbsolute(options.socketPath) || options.socketPath.includes("\0"))
      throw protocol.error("external signer socket path must be absolute");
    if (
      !Number.isInteger(options.timeoutMs) ||
      options.timeoutMs < 250 ||
      options.timeoutMs > 30_000
    )
      throw protocol.error("external signer timeout must be between 250 and 30000 ms");
    this.publicKey = options.publicKey;
  }

  async #request(
    method: "GET" | "POST",
    path: string,
    body: Buffer,
  ): Promise<Record<string, unknown>> {
    if (body.length > this.protocol.maximumRequestBytes)
      throw this.protocol.error("external signer request exceeds the size limit");
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const response = await Promise.race([
        Promise.resolve().then(() =>
          (this.options.transport ?? transport(this.protocol.error))({
            socketPath: this.options.socketPath,
            timeoutMs: this.options.timeoutMs,
            method,
            path,
            body,
            signal: controller.signal,
          }),
        ),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            const error = this.protocol.error("external signer request timed out");
            controller.abort(error);
            reject(error);
          }, this.options.timeoutMs);
        }),
      ]);
      if (response.statusCode !== 200)
        throw this.protocol.error(
          `external signer rejected the request with HTTP ${response.statusCode}`,
        );
      if (response.body.length > MAX_RESPONSE_BYTES)
        throw this.protocol.error("external signer response exceeds the size limit");
      let parsed: unknown;
      try {
        parsed = JSON.parse(response.body.toString("utf8"));
      } catch {
        throw this.protocol.error("external signer returned invalid JSON");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw this.protocol.error("external signer response must be an object");
      return parsed as Record<string, unknown>;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async assertReady(): Promise<void> {
    const body = await this.#request("GET", "/v1/health", Buffer.alloc(0));
    if (body.version !== 1 || body.status !== "ready" || body.publicKey !== this.publicKey)
      throw this.protocol.error("external signer health response does not match configuration");
  }

  async signDigest(digest: Buffer, intent: Intent): Promise<Buffer> {
    if (digest.length !== 32)
      throw this.protocol.error("external signer requires an exact 32-byte digest");
    this.protocol.assertIntent(intent, this.publicKey, digest);
    const requestId = randomUUID();
    const response = await this.#request(
      "POST",
      "/v1/sign/ed25519",
      Buffer.from(
        JSON.stringify({
          version: 1,
          requestId,
          publicKey: this.publicKey,
          digestHex: digest.toString("hex"),
          intent,
        }),
      ),
    );
    if (
      response.version !== 1 ||
      response.requestId !== requestId ||
      response.publicKey !== this.publicKey ||
      response.digestHex !== digest.toString("hex")
    )
      throw this.protocol.error("external signer response does not match its request");
    if (
      typeof response.signatureBase64 !== "string" ||
      !/^[A-Za-z0-9+/]{86}==$/.test(response.signatureBase64)
    )
      throw this.protocol.error("external signer returned a malformed Ed25519 signature");
    const signature = Buffer.from(response.signatureBase64, "base64");
    if (signature.length !== 64 || signature.toString("base64") !== response.signatureBase64)
      throw this.protocol.error("external signer returned a non-canonical Ed25519 signature");
    return signature;
  }
}
