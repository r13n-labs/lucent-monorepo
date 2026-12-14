/**
 * Asset marks for the collateral and debt units.
 *
 * The mark carries the unit so aligned financial columns do not repeat "XLM"
 * or "starUSD" on every row. Marks are decorative: each is `aria-hidden` and
 * every column that uses one states its unit in the column header, so the unit
 * is never communicated by the glyph alone.
 */
export type AssetSymbol = "XLM" | "starUSD";

export function AssetMark({ asset, className }: { asset: AssetSymbol; className?: string }) {
  return (
    <span className={`lucent-asset-mark lucent-asset-mark-${asset === "XLM" ? "xlm" : "starusd"} ${className ?? ""}`} aria-hidden="true">
      {asset === "XLM" ? <XlmGlyph /> : <StarUsdGlyph />}
    </span>
  );
}

/** Stellar's rocket/orbit mark, simplified to two crossing arcs. */
function XlmGlyph() {
  return (
    <svg viewBox="0 0 16 16" width="10" height="10" fill="none" focusable="false">
      <path
        d="M2.4 4.9a6 6 0 0 1 10.9 3.4M13.6 11.1A6 6 0 0 1 2.7 7.7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path d="M1.6 11.4 14.4 4.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/** A four-point star for starUSD, echoing the Lucent mark's radiance. */
function StarUsdGlyph() {
  return (
    <svg viewBox="0 0 16 16" width="10" height="10" fill="none" focusable="false">
      <path
        d="M8 1.6c.5 3.2 3.2 5.9 6.4 6.4-3.2.5-5.9 3.2-6.4 6.4-.5-3.2-3.2-5.9-6.4-6.4C4.8 7.5 7.5 4.8 8 1.6Z"
        fill="currentColor"
      />
    </svg>
  );
}
