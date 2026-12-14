#!/usr/bin/env bash

# Offline validation of a production SEP-40 one- or two-source price-feed profile.
# Does not touch the network. Source bounds mirror contracts/xlm-usd-price-feed/src/lib.rs.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

PROFILE="${1:-}"
if [[ -z "$PROFILE" ]]; then
  die "usage: $0 <path-to-production-price-feed-profile.json>"
fi

# Resolve relative paths against the caller's working directory first, then
# against the repository root for convenience.
if [[ "$PROFILE" != /* ]]; then
  if [[ -f "$PROFILE" ]]; then
    PROFILE="$(cd -P "$(dirname "$PROFILE")" && pwd)/$(basename "$PROFILE")"
  elif [[ -f "$ROOT_DIR/$PROFILE" ]]; then
    PROFILE="$ROOT_DIR/$PROFILE"
  else
    die "profile not found: $PROFILE (cwd=$(pwd))"
  fi
fi
[[ -f "$PROFILE" ]] || die "profile not found: $PROFILE"

jq -e . "$PROFILE" >/dev/null || die "profile is not valid JSON: $PROFILE"

require_jq() {
  local description="$1"
  local expression="$2"
  local integer_filter='def integer_in_range($min; $max):
    tonumber | . == floor and . >= $min and . <= $max;'
  if ! jq -e "$integer_filter $expression" "$PROFILE" >/dev/null 2>&1; then
    die "production price feed profile: $description ($PROFILE)"
  fi
}

# Soroban contract IDs: strkey type C + 55 base32 chars [A-Z2-7] (no 0/1/8).
STRKEY_C='^C[A-Z2-7]{55}$'

require_jq "price_feed.kind must be production_sep40" \
  '.price_feed.kind == "production_sep40"'

require_jq "profile_schema_version must be 1 (historical) or 2" '.profile_schema_version == 1 or .profile_schema_version == 2'
if [[ "$(jq -r '.profile_schema_version' "$PROFILE")" == "1" ]]; then
  require_jq "source_max_age must be an integer in 1..=720" \
    '(.price_feed.source_max_age | integer_in_range(1; 720))'

  require_jq "fallback_max_age is removed: stale prices never authorize live operations" \
    '(.price_feed | has("fallback_max_age") | not)'

  require_jq "secondary and max_deviation must either both be absent or both be configured" \
    '((.price_feed.secondary == null) and (.price_feed.max_deviation == null))
     or ((.price_feed.secondary != null) and (.price_feed.max_deviation != null))'

  require_jq "dual-source max_deviation must be an integer in 0..=PRICE_SCALE/2 (5e13)" \
    'if .price_feed.max_deviation == null then true
     else (.price_feed.max_deviation | integer_in_range(0; 50000000000000))
     end'

else
  require_jq "v2 uses per-source ages and a fixed 2% threshold; legacy limit fields are not accepted" \
    '(.price_feed | has("source_max_age") or has("fallback_max_age") or has("max_deviation") or has("redemption_deviation") | not)'
  require_jq "primary.max_age must be an integer in 1..=720" \
    '(.price_feed.primary.max_age | integer_in_range(1; 720))'
  require_jq "secondary.max_age must be an integer in 1..=46800" \
    'if .price_feed.secondary == null then true else (.price_feed.secondary.max_age | integer_in_range(1; 46800)) end'
fi

require_jq "primary.expected_base must be USD" \
  '.price_feed.primary.expected_base == "USD"'

require_jq "secondary.expected_base must be USD" \
  'if .price_feed.secondary == null then true
   else .price_feed.secondary.expected_base == "USD"
   end'

require_jq "primary.query_asset must identify XLM as Other(XLM) or the native XLM SAC" \
  "(.price_feed.primary.query_asset |
     ((keys == [\"Other\"] and .Other == \"XLM\")
      or (keys == [\"Stellar\"] and (.Stellar | type) == \"string\"
          and (.Stellar | test(\"${STRKEY_C}\")))))"

require_jq "secondary.query_asset must identify XLM as Other(XLM) or the native XLM SAC" \
  "if .price_feed.secondary == null then true
   else (.price_feed.secondary.query_asset |
     ((keys == [\"Other\"] and .Other == \"XLM\")
      or (keys == [\"Stellar\"] and (.Stellar | type) == \"string\"
          and (.Stellar | test(\"${STRKEY_C}\")))))
   end"

require_jq "primary.decimals must be an integer in 0..=18" \
  '(.price_feed.primary.decimals | integer_in_range(0; 18))'

require_jq "secondary.decimals must be an integer in 0..=18" \
  'if .price_feed.secondary == null then true
   else (.price_feed.secondary.decimals | integer_in_range(0; 18))
   end'

require_jq "primary.oracle must be a 56-char C-strkey" \
  "(.price_feed.primary.oracle | type) == \"string\" and (.price_feed.primary.oracle | test(\"${STRKEY_C}\"))"

require_jq "secondary.oracle must be a 56-char C-strkey" \
  "if .price_feed.secondary == null then true
   else (.price_feed.secondary.oracle | type) == \"string\"
        and (.price_feed.secondary.oracle | test(\"${STRKEY_C}\"))
   end"

require_jq "primary and secondary oracles must be distinct" \
  'if .price_feed.secondary == null then true
   else .price_feed.primary.oracle != .price_feed.secondary.oracle
   end'

# Placeholders are never valid strkeys (contain 0/1/8 and wrong length), so the
# structural check already rejects them. Explicit message if someone weakens it.
if grep -q 'CPLACEHOLDER\|PLACEHOLDER' "$PROFILE"; then
  die "production price feed profile must not contain placeholder addresses: $PROFILE"
fi

printf 'validated production price feed profile: %s\n' "$PROFILE"
printf 'kind: production_sep40\n'
if jq -e '.price_feed.secondary == null' "$PROFILE" >/dev/null; then
  printf 'source policy: single\n'
else
  printf 'source policy: dual\n'
fi
printf 'primary: %s asset=%s (decimals=%s)\n' \
  "$(jq -r '.price_feed.primary.oracle' "$PROFILE")" \
  "$(jq -c '.price_feed.primary.query_asset' "$PROFILE")" \
  "$(jq -r '.price_feed.primary.decimals' "$PROFILE")"
if jq -e '.price_feed.secondary != null' "$PROFILE" >/dev/null; then
  printf 'secondary: %s asset=%s (decimals=%s)\n' \
    "$(jq -r '.price_feed.secondary.oracle' "$PROFILE")" \
    "$(jq -c '.price_feed.secondary.query_asset' "$PROFILE")" \
    "$(jq -r '.price_feed.secondary.decimals' "$PROFILE")"
fi
printf 'source limits and policy: %s\n' "$(jq -c '.price_feed | {primary_max_age: .primary.max_age, secondary_max_age: .secondary.max_age}' "$PROFILE")"
