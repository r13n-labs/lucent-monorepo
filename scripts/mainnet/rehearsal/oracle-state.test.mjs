import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./oracle-state.mjs', import.meta.url));
for (const endpoint of [
  'https://mainnet.sorobanrpc.com', 'http://example.com:8000',
  'http://127.0.0.1', 'http://user:password@127.0.0.1:8000',
  'http://127.0.0.1.example.com:8000', 'https://localhost:8000',
]) {
  test(`rejects import endpoint ${endpoint} before reading any key`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'lucent-import-guard-'));
    try {
      const result = spawnSync(process.execPath, [script, 'import', directory], {
        encoding: 'utf8', timeout: 5000,
        env: { ...process.env, LUCENT_RPC_URL: endpoint, XDG_CONFIG_HOME: join(directory, 'keys') },
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Provider imports require an explicit loopback HTTP endpoint/);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
}
for (const outside of ['-outside/keys', '/../../keys']) {
test(`rejects non-isolated CLI identities (${outside}) before connecting even to loopback`, () => {
  const directory = mkdtempSync(join(tmpdir(), 'lucent-import-guard-'));
  try {
    const result = spawnSync(process.execPath, [script, 'import', directory], {
      encoding: 'utf8', timeout: 5000,
      env: { ...process.env, LUCENT_RPC_URL: 'http://127.0.0.1:1', XDG_CONFIG_HOME: `${directory}${outside}` },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Imports require isolated disposable CLI identities/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
}
