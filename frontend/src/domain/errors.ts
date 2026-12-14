export const PROTOCOL_ERROR_GUIDANCE: Record<string, string> = {
  BelowMinimumDebt:
    "Vaults must keep at least 100 starUSD of debt. To repay everything, use Close: it repays the full debt (including upfront fee and interest) and returns your XLM.",
  BelowMinimumCollateralRatio:
    "Add collateral, reduce debt, or choose a safer amount.",
  BelowCriticalCollateralRatio:
    "This action would make the branch less safe while system collateral is below its critical threshold.",
  UpfrontFeeTooHigh: "The fee changed beyond your limit. Review a new quote.",
  RateChangeTooSoon:
    "This delegated or batch rate change is not available until the displayed ledger time.",
  MintingDebtPaused:
    "New debt is paused; repayment and safe collateral management remain available.",
  ProtocolShutdown:
    "Normal vault adjustments are disabled. Use close, funded claims, or urgent redemption where eligible.",
  NotTroveOwner: "Connect the current vault owner or approve the requested wallet action.",
  StaleSimulation: "Protocol state changed. Refresh and review the updated transaction.",
  InvalidOrderingHint:
    "The vault list position is stale. Simulate again so the app can pick a fresh neighbor.",
  InvalidAmount: "This amount is not valid for the selected action.",
};

const HOST_ERROR_CODE = /Error\(Contract,\s*#(\d+)\)/;

export function namedErrorFromHostLog(raw: string): string | null {
  if (/insert/i.test(raw) && /Error\(Contract,\s*#9\)/.test(raw)) {
    return "InvalidOrderingHint";
  }
  const match = raw.match(HOST_ERROR_CODE);
  if (!match) {
    return null;
  }
  const code = Number(match[1]);
  const byCode: Record<number, string> = {
    13: "MintingDebtPaused",
    14: "ProtocolShutdown",
    16: "UpfrontFeeTooHigh",
    17: "BelowMinimumDebt",
    18: "BelowMinimumCollateralRatio",
    19: "BelowCriticalCollateralRatio",
    20: "DebtCapExceeded",
    24: "RateChangeTooSoon",
  };
  return byCode[code] ?? null;
}

export function decodeProtocolError(raw: string): { title: string; guidance: string; detail: string } {
  const named = namedErrorFromHostLog(raw);
  if (named && PROTOCOL_ERROR_GUIDANCE[named]) {
    return { title: named, guidance: PROTOCOL_ERROR_GUIDANCE[named], detail: raw };
  }
  for (const [code, guidance] of Object.entries(PROTOCOL_ERROR_GUIDANCE)) {
    if (raw.includes(code)) {
      return { title: code, guidance, detail: raw };
    }
  }
  return {
    title: "Transaction failed",
    guidance: "Review the technical details and try a fresh simulation.",
    detail: raw,
  };
}
