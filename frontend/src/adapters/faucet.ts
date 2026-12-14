import { parseToken } from "@/domain/format.ts";

// Friendbot only creates accounts; this is not a real failure.
export const FRIENDBOT_ALREADY_FUNDED =
  "This account already exists on this network. Friendbot only creates and funds new accounts, so it cannot top this one up.";

// Quickstart is proxied by Vite dev; public networks are reached directly.
export function browserBase(url: string): string {
  if (import.meta.env.DEV && /localhost:8000/.test(url)) {
    return url.includes("friendbot") ? "/friendbot" : "/horizon";
  }
  return url;
}

export function friendbotUrlFor(base: string, address: string): string {
  const proxied = browserBase(base);
  const url = new URL(proxied, "http://localhost");
  url.searchParams.set("addr", address);
  if (proxied.startsWith("http://") || proxied.startsWith("https://")) {
    return url.toString();
  }
  return `${url.pathname}${url.search}`;
}

// Friendbot errors are an RFC 7807 body; prefer its `detail` over the status code.
export function friendbotErrorMessage(status: number, body: string): string {
  let detail = "";
  try {
    const parsed = JSON.parse(body) as { detail?: unknown; title?: unknown };
    if (typeof parsed.detail === "string") {
      detail = parsed.detail;
    } else if (typeof parsed.title === "string") {
      detail = parsed.title;
    }
  } catch {
    detail = body.trim().slice(0, 200);
  }
  if (/already funded|already exists|op_already_exists/i.test(detail)) {
    return FRIENDBOT_ALREADY_FUNDED;
  }
  return detail
    ? `Friendbot funding failed (${status}): ${detail}`
    : `Friendbot funding failed (${status})`;
}

export async function fundAddress(friendbotBase: string, address: string): Promise<void> {
  const response = await fetch(friendbotUrlFor(friendbotBase, address));
  if (!response.ok) {
    throw new Error(friendbotErrorMessage(response.status, await response.text()));
  }
}

export type NativeAccount = { exists: boolean; xlm: bigint };

export async function fetchNativeAccount(
  horizonBase: string,
  address: string,
): Promise<NativeAccount> {
  const base = browserBase(horizonBase).replace(/\/$/, "");
  const response = await fetch(`${base}/accounts/${address}`);
  if (response.status === 404) {
    return { exists: false, xlm: 0n };
  }
  if (!response.ok) {
    throw new Error(`Horizon lookup failed (${response.status})`);
  }
  const account = (await response.json()) as {
    balances?: Array<{ asset_type: string; balance: string }>;
  };
  const native = (account.balances ?? []).find((entry) => entry.asset_type === "native");
  return { exists: true, xlm: native ? parseToken(native.balance) : 0n };
}
