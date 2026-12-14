/**
 * `@stellar/stellar-base` needs `TextEncoder`/`TextDecoder` at module load
 * time (for XDR/strkey encoding) and assumes the host provides them as
 * globals — true in a real Node process, but not inside `@subql/node-stellar`'s
 * sandboxed mapping VM (reproduced against a live local chain: crashed with
 * `ReferenceError: TextEncoder is not defined` on the very first block).
 * `--unsafe` (already required for `unsafeSorobanApi`, see chain/views.ts)
 * permits built-in Node modules, so `node:util`'s versions are used here
 * rather than a userland polyfill package.
 *
 * This must run before the `export * from` lines below, and as inline code
 * rather than an imported polyfill module — `subql build` no longer
 * guarantees the load order of a separate polyfill file (its own warning:
 * "Support for pollyfill files has been removed. Please move the code to the
 * top of your entry index.ts file").
 */
import { TextDecoder, TextEncoder } from "node:util";

const g = globalThis as { TextEncoder?: unknown; TextDecoder?: unknown };
if (typeof g.TextEncoder === "undefined") g.TextEncoder = TextEncoder;
if (typeof g.TextDecoder === "undefined") g.TextDecoder = TextDecoder;

// Handler surface referenced by project.ts. SubQuery resolves every `handler`
// name in the manifest against this module's exports.
export * from "./mappings/troveManager";
export * from "./mappings/troveNft";
export * from "./mappings/borrowerOps";
export * from "./mappings/pools";
export * from "./mappings/stabilityPool";
export * from "./mappings/collSurplus";
export * from "./mappings/branchManager";
export * from "./mappings/registry";
export * from "./mappings/priceFeed";
export * from "./mappings/starUsd";
export * from "./mappings/periodic";
export { handleEvent } from "./mappings/event";
