import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const files = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { cwd: root },
)
  .toString("utf8")
  .split("\0")
  .filter(Boolean);
const patterns = [
  { name: "Stellar secret seed", value: /(?:^|[^A-Z2-7])S[A-Z2-7]{55}(?:$|[^A-Z2-7])/ },
  { name: "Telegram bot token", value: /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/ },
  { name: "private key block", value: /-----BEGIN (?:EC |RSA )?PRIVATE KEY-----/ },
  {
    name: "assigned bot secret",
    value:
      /(?:LIQUIDATOR_SECRET|REDEMPTION_REDEEMER_SECRET)[ \t]*=[ \t]*(?!<|\$|\{)[A-Za-z0-9_-]{20,}/,
  },
];
const findings = [];

for (const file of files) {
  if (file.startsWith("src/shared/stellar/generated/")) continue;
  let source;
  try {
    source = readFileSync(resolve(root, file), "utf8");
  } catch {
    continue;
  }
  for (const pattern of patterns) {
    if (pattern.value.test(source)) findings.push(`${file}: possible ${pattern.name}`);
  }
}

if (findings.length > 0) {
  process.stderr.write(`${findings.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("no supported secret patterns found in repository files\n");
}
