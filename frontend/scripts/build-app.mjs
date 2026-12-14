// Production build for the app.starusd.xyz Worker.
//
// `src/config/generated/local-deployment.json` is a gitignored local-only
// artifact whose URLs point at the Docker Quickstart on localhost. It is
// dev-gated in src/config/load-config.ts, but move it aside anyway so a
// developer machine physically cannot ship localhost endpoints, then always
// put it back. The sibling public configs are committed and stay in place.
import { existsSync, renameSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const frontendDir = resolve(import.meta.dirname, '..')
const localConfig = resolve(frontendDir, 'src/config/generated/local-deployment.json')
const parkedConfig = resolve(frontendDir, 'src/config/.local-deployment.parked.json')

const hadLocalConfig = existsSync(localConfig)

if (hadLocalConfig) {
  if (existsSync(parkedConfig)) {
    rmSync(parkedConfig)
  }
  renameSync(localConfig, parkedConfig)
  console.log('Parked local deployment config for the production build.')
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: frontendDir, stdio: 'inherit' })
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

try {
  // Regenerate the committed public configs so they can never drift from
  // deployments/testnet-xlm.json and deployments/mainnet-xlm.json.
  run('npm', ['run', 'config:testnet'])
  run('npm', ['run', 'config:mainnet'])
  run('npm', ['run', 'build'])
} finally {
  if (hadLocalConfig) {
    renameSync(parkedConfig, localConfig)
    console.log('Restored local deployment config.')
  }
}
