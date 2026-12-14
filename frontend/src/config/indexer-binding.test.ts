import { describe, expect, it, vi } from "vitest";
import { checkIndexerBinding } from "./indexer-binding.ts";

const indexer = { url: "https://indexer.example/g", fingerprint: "a".repeat(64) };
const reply = (body: unknown, init?: ResponseInit) =>
  vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), init)) as unknown as typeof fetch;
const served = (fingerprint: string) => reply({ data: { indexerState: { fingerprint } } });

describe("checkIndexerBinding", () => {
  it("accepts an indexer serving the pinned fingerprint", async () => {
    await expect(checkIndexerBinding(indexer, served("a".repeat(64)))).resolves.toBeNull();
  });
  it("reports a re-indexed deployment with a new fingerprint", async () => {
    await expect(checkIndexerBinding(indexer, served("b".repeat(64)))).resolves.toMatch(/serves fingerprint b{64}/);
  });
  it("reports HTTP errors, bad bodies, empty state and network failures", async () => {
    await expect(checkIndexerBinding(indexer, reply("x", { status: 502 }))).resolves.toMatch(/HTTP 502/);
    await expect(checkIndexerBinding(indexer, reply("<html>"))).resolves.toMatch(/GraphQL JSON/);
    await expect(checkIndexerBinding(indexer, reply({ data: { indexerState: null } }))).resolves.toMatch(/undefined/);
    const down = vi.fn(async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
    await expect(checkIndexerBinding(indexer, down)).resolves.toMatch(/unreachable \(ECONNREFUSED\)/);
  });
});
