import { expect, it } from "vitest";
import * as entry from "./index.ts";

it("Worker entry exports only a default handler with fetch", () => {
  expect(Object.keys(entry)).toEqual(["default"]);
  expect(typeof entry.default.fetch).toBe("function");
});
