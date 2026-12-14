// Bounded transport inside the SubQuery --unsafe VM; no external worker.
// The SDK barrel/axios is incompatible with this mapping sandbox.
import { request as http } from "node:http";
import { request as https } from "node:https";
import { URL } from "node:url";
import { setTimeout, clearTimeout } from "node:timers";
import { ADDRESSES } from "../config";
export async function rpcRequest(method: string, params: unknown, timeoutMs = 8000): Promise<any> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  return new Promise((resolve, reject) => {
    const url = new URL(process.env.LUCENT_RPC_URL ?? ADDRESSES.rpcUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("RPC URL must use HTTP(S)");
    const req = (url.protocol === "https:" ? https : http)(url, {
      method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, res => {
      const chunks: Buffer[] = []; let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) req.destroy(new Error("RPC response exceeds 8 MiB"));
        else chunks.push(chunk);
      });
      res.on("error", error => { clearTimeout(deadline); req.destroy(); reject(error); });
      res.on("end", () => {
        clearTimeout(deadline);
        try {
          if (res.statusCode !== 200) throw new Error(`RPC HTTP ${res.statusCode}`);
          const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (result.error) throw new Error(`RPC ${method}: ${JSON.stringify(result.error)}`);
          resolve(result.result);
        } catch (error) { reject(error); }
      });
    });
    const deadline = setTimeout(() => req.destroy(new Error(`RPC ${method} timed out`)), Math.max(1, Math.min(8000, timeoutMs)));
    req.on("error", error => { clearTimeout(deadline); reject(error); }); req.end(body);
  });
}
