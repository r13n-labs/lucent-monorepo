#!/usr/bin/env bash

# Offline regressions for price-feed profile validation and Stellar CLI encoding.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
FIXTURE="$ROOT_DIR/contracts/xlm-usd-price-feed/fixtures/profiles/reflector-mainnet-single.fixture.json"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

config_json() {
  # Keep local deployment configuration out of this offline test.
  LUCENT_ENV_FILE= LUCENT_DEPLOYMENT_PROFILE="$1" \
    bash -c 'source "$1/common.sh"; production_price_feed_config_json' _ "$SCRIPT_DIR"
}

"$SCRIPT_DIR/validate-production-price-feed-profile.sh" "$FIXTURE" >/dev/null
config_json "$FIXTURE" | jq -e '.source_policy == "Single" and .primary.max_age == 720' >/dev/null

# The second address is a structural fixture, not a deployed feed.
jq '.price_feed.secondary = .price_feed.primary
    | .price_feed.secondary.oracle = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M"' "$FIXTURE" > "$TMP_DIR/dual.json"
"$SCRIPT_DIR/validate-production-price-feed-profile.sh" "$TMP_DIR/dual.json" >/dev/null
config_json "$TMP_DIR/dual.json" | jq -e '.source_policy.Dual.max_age == 720 and (.source_policy.Dual | has("secondary") | not)' >/dev/null

# Exercise integer bounds for both supported profile representations.
for values in '[1, 1, 0, 18]' '[720, 46800, 18, 0]' '["1", "1", "0", "18"]' '["720", "46800", "18", "0"]'; do
  jq --argjson values "$values" \
    '.price_feed.primary.max_age = $values[0]
     | .price_feed.secondary.max_age = $values[1]
     | .price_feed.primary.decimals = $values[2]
     | .price_feed.secondary.decimals = $values[3]' \
    "$TMP_DIR/dual.json" > "$TMP_DIR/profile.json"
  "$SCRIPT_DIR/validate-production-price-feed-profile.sh" "$TMP_DIR/profile.json" >/dev/null
done

for source in primary secondary; do
  max_age=720
  if [[ "$source" == secondary ]]; then max_age=46800; fi
  for invalid_age in '0' '"0"' "$((max_age + 1))" "\"$((max_age + 1))\""; do
    jq --arg source "$source" --argjson age "$invalid_age" '.price_feed[$source].max_age = $age' \
      "$TMP_DIR/dual.json" > "$TMP_DIR/profile.json"
    if "$SCRIPT_DIR/validate-production-price-feed-profile.sh" "$TMP_DIR/profile.json" \
      > "$TMP_DIR/validation.log" 2>&1; then
      printf 'error: validator accepted %s.max_age=%s\n' "$source" "$invalid_age" >&2
      exit 1
    fi
  done
done

for field in primary.max_age secondary.max_age primary.decimals secondary.decimals; do
  for invalid in '0.5' '"0.5"' '14.5' '"14.5"' '-1' 'null' 'true' '"invalid"'; do
    jq --arg field "$field" --argjson invalid "$invalid" \
      'setpath(["price_feed"] + ($field | split(".")); $invalid)' \
      "$TMP_DIR/dual.json" > "$TMP_DIR/profile.json"
    if "$SCRIPT_DIR/validate-production-price-feed-profile.sh" "$TMP_DIR/profile.json" \
      > "$TMP_DIR/validation.log" 2>&1; then
      printf 'error: validator accepted %s=%s\n' "$field" "$invalid" >&2
      exit 1
    fi
  done
done

jq '.price_feed.redemption_deviation = "2000000000000"' "$TMP_DIR/dual.json" > "$TMP_DIR/profile.json"
if "$SCRIPT_DIR/validate-production-price-feed-profile.sh" "$TMP_DIR/profile.json" >/dev/null 2>&1; then
  printf 'error: validator accepted removed redemption_deviation setting\n' >&2
  exit 1
fi
"$SCRIPT_DIR/validate-production-price-feed-profile.sh" "$ROOT_DIR/config/branches/production-xlm-reflector-redstone.json" >/dev/null
config_json "$ROOT_DIR/config/branches/production-xlm-reflector-redstone.json" | jq -e '.primary.max_age == 720 and .source_policy.Dual.max_age == 45000' >/dev/null
config_json "$ROOT_DIR/config/branches/testnet-xlm-reflector.json" | jq -e '.source_max_age == 720 and (.primary | has("max_age") | not)' >/dev/null
jq '.price_feed.secondary = .price_feed.primary
    | .price_feed.secondary.oracle = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M"
    | .price_feed.max_deviation = "5000000000000"' "$ROOT_DIR/config/branches/testnet-xlm-reflector.json" > "$TMP_DIR/legacy-dual.json"
"$SCRIPT_DIR/validate-production-price-feed-profile.sh" "$TMP_DIR/legacy-dual.json" >/dev/null
config_json "$TMP_DIR/legacy-dual.json" | jq -e '.source_policy.Dual.max_deviation == "5000000000000" and .source_policy.Dual.secondary.decimals == 14' >/dev/null
printf 'production price feed profile regression checks passed\n'
