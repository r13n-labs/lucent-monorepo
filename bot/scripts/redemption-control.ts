// Load the private operator token with node --env-file; never put it in command arguments.
const action = process.argv[2] ?? "";
if (!["status", "resume", "pause"].includes(action)) {
  throw new Error(
    "usage: node --env-file=.env.redemption-audit --import tsx scripts/redemption-control.ts status|resume|pause",
  );
}
if (process.env.LUCENT_ENV !== "testnet")
  throw new Error("this helper requires testnet configuration");
const port = Number(process.env.REDEMPTION_PORT ?? "3011");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid local API port");
const token = process.env.REDEMPTION_OPERATOR_TOKEN;
if (action !== "status" && !token) throw new Error("operator token is missing from the env file");
const path = action === "status" ? "automation" : `control/${action}`;
const response = await fetch(`http://127.0.0.1:${port}/v1/redemption/${path}`, {
  method: action === "status" ? "GET" : "POST",
  headers: action === "status" ? {} : { authorization: `Bearer ${token}` },
  signal: AbortSignal.timeout(10000),
});
if (!response.ok) throw new Error(`local operator API returned HTTP ${response.status}`);
const body = (await response.json()) as { status?: unknown };
// Control responses include an approval-scope digest; print only public worker status.
process.stdout.write(`${JSON.stringify(body.status ?? body, null, 2)}\n`);
