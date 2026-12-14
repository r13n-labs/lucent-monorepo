import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inspect } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { main } from "../scripts/record-assembly-fixture.js";
import { RpcPool } from "../src/shared/stellar/rpc-pool.js";
import {
  RpcHttpStatusError,
  RpcTransportError,
  createRpcServer,
} from "../src/shared/stellar/rpc-server.js";
import { validateRpcUrl } from "../src/shared/stellar/rpc-url.js";
import { startFaultServer } from "./rpc-fault-server.js";

// Synthetic only: none of these is a real credential.
const PATH_SECRET = "SYNTHETIC-PATH-KEY-7f3a91c2";
const USER_SECRET = "SYNTHETIC-USERINFO-9d41e0b7";
const BOT_DIRECTORY = resolve(import.meta.dirname, "..");

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** Every representation a logger, a crash dump or an alert could produce for an error. */
function renderings(error: unknown): string {
  const seen = new Set<unknown>();
  const parts: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    parts.push(inspect(value, { depth: null, showHidden: true }));
    try {
      parts.push(JSON.stringify(value, Object.getOwnPropertyNames(value)));
    } catch {
      // Non-serialisable error: the inspect() rendering above already covers it.
    }
    if (value instanceof Error) {
      parts.push(value.message, String(value.stack));
      walk(value.cause);
    }
    if (value instanceof AggregateError) value.errors.forEach(walk);
  };
  walk(error);
  return parts.join("\n");
}

function expectNoSecret(text: string): void {
  expect(text).not.toContain(PATH_SECRET);
  expect(text).not.toContain(USER_SECRET);
}

describe("record-assembly-fixture failure paths never print the RPC URL", () => {
  const urls = {
    "userinfo and path on an invalid host": `https://operator:${USER_SECRET}@example.invalid/v1/${PATH_SECRET}`,
    "path on a refused port": `http://127.0.0.1:1/v1/${PATH_SECRET}`,
    "path on an unresolvable host": `https://example.invalid/v1/${PATH_SECRET}`,
    "unparsable URL": `https://exa mple.invalid/${PATH_SECRET}`,
  };

  it.each(Object.entries(urls))("main(): %s", async (_name, rpcUrl) => {
    const directory = mkdtempSync(join(tmpdir(), "record-fixture-"));
    const out: string[] = [];
    const err: string[] = [];
    try {
      const code = await main(
        { LUCENT_RPC_URL: rpcUrl },
        { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
        join(directory, "fixture.json"),
      );
      expect(code).toBe(1);
      expect(err.join("")).toMatch(/^record-assembly-fixture failed: name=\w+/);
      expectNoSecret(out.join("") + err.join(""));
      // A failed recording must not leave a partial fixture behind.
      expect(readdirSync(directory)).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("main(): an HTTP error status prints the status, not the URL", async () => {
    const fixture = await startFaultServer("http-502");
    closers.push(fixture.close);
    const err: string[] = [];
    const code = await main(
      { LUCENT_RPC_URL: `${fixture.url}/${PATH_SECRET}` },
      { stdout: () => undefined, stderr: (text) => err.push(text) },
      join(tmpdir(), "never-written.json"),
    );
    expect(code).toBe(1);
    expectNoSecret(err.join(""));
  });

  it("the script process exits non-zero with clean stdout and stderr", () => {
    for (const rpcUrl of Object.values(urls)) {
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/record-assembly-fixture.ts"],
        {
          cwd: BOT_DIRECTORY,
          env: { PATH: process.env.PATH ?? "", LUCENT_RPC_URL: rpcUrl },
          encoding: "utf8",
          timeout: 60_000,
        },
      );
      expect(result.status).toBe(1);
      expectNoSecret(`${result.stdout}\n${result.stderr}`);
      expect(result.stderr).toContain("record-assembly-fixture failed:");
    }
  });

  it("ttl-network-max exits non-zero with clean stdout and stderr", () => {
    for (const rpcUrl of Object.values(urls)) {
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/ttl-network-max.ts"],
        {
          cwd: BOT_DIRECTORY,
          env: { PATH: process.env.PATH ?? "", LUCENT_RPC_URL: rpcUrl },
          encoding: "utf8",
          timeout: 60_000,
        },
      );
      expect(result.status).toBe(1);
      expectNoSecret(`${result.stdout}\n${result.stderr}`);
    }
  });
});

describe("the shared RPC boundary does not carry the URL in any error form", () => {
  it.each([
    ["a refused connection", `http://127.0.0.1:1/${PATH_SECRET}`],
    ["an unresolvable host", `https://example.invalid/${PATH_SECRET}`],
    [
      "credentials in the userinfo",
      `https://operator:${USER_SECRET}@example.invalid/${PATH_SECRET}`,
    ],
    [
      "credentials in the userinfo over local HTTP",
      `http://operator:${USER_SECRET}@127.0.0.1:1/${PATH_SECRET}`,
    ],
  ])("transport failure: %s", async (_name, url) => {
    const server = createRpcServer({ url, allowHttp: true, timeoutMs: 2_000 });
    const error = await server.getHealth().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RpcTransportError);
    expectNoSecret(renderings(error));
  });

  it("an HTTP error status keeps only the status", async () => {
    const fixture = await startFaultServer("http-502");
    closers.push(fixture.close);
    const server = createRpcServer({
      url: `${fixture.url}/${PATH_SECRET}`,
      allowHttp: true,
      timeoutMs: 2_000,
    });
    const error = await server.getHealth().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RpcHttpStatusError);
    expect(error).toMatchObject({ response: { status: 502 } });
    expect(error).not.toHaveProperty("config");
    expect(error).not.toHaveProperty("request");
    expectNoSecret(renderings(error));
  });

  it("an invalid URL throws an error without the rejected string", () => {
    const url = `https://exa mple.invalid/${PATH_SECRET}`;
    let thrown: unknown;
    try {
      createRpcServer({ url, timeoutMs: 1_000 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expectNoSecret(renderings(thrown));
    let validation: unknown;
    try {
      validateRpcUrl(url, "LUCENT_RPC_URLS");
    } catch (error) {
      validation = error;
    }
    expect(validation).toMatchObject({ message: "LUCENT_RPC_URLS must be a valid URL" });
    expectNoSecret(renderings(validation));
  });

  it("the pool's aggregate failure, endpoint status and last error stay clean", async () => {
    const pool = new RpcPool([`http://127.0.0.1:1/${PATH_SECRET}`], {}, { requestTimeoutMs: 500 });
    const error = await pool
      .withEndpoint("health", ({ server }) => server.getHealth())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AggregateError);
    expectNoSecret(renderings(error));
    await pool.probeAll();
    const lastErrors = pool.statuses().map((status) => status.lastError ?? "");
    expectNoSecret(lastErrors.join("\n"));
  });
});
