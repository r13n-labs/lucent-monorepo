import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { z } from "zod";

export const booleanString = z
  .enum(["true", "false"])
  .default("false")
  .transform((value) => value === "true");

export const optionalNonEmptyString = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.string().min(1).optional(),
);

export function parseHeaders(path: string | undefined, field: string): Record<string, string> {
  if (!path) return {};
  const absolutePath = resolve(path);
  const mode = statSync(absolutePath).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(`${field} must not be readable by group or others`);
  }
  const raw = JSON.parse(readFileSync(absolutePath, "utf8")) as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${field} must contain a JSON object`);
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      throw new Error(`RPC header ${key} must be a string`);
    }
    headers[key] = value;
  }
  return headers;
}
