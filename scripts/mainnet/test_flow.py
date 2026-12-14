"""Offline failure/recovery checks. Real signing is covered by the local rehearsal."""
import json
import os
from pathlib import Path
import shlex
from test_multisig import public
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
PROFILE = ROOT / "config/branches/mainnet-xlm-reflector-redstone.json"


class DeploymentFlow(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.manifest = Path(self.directory.name) / "manifest.json"
        self.manifest.write_text('{"steps":{}}')
        self.env = dict(os.environ)
        for key in list(self.env):
            if key.startswith(("LUCENT_", "STELLAR_")):
                del self.env[key]
        self.env.update({
            "LUCENT_DEPLOYMENT_MODE": "mainnet",
            "LUCENT_NETWORK": "public",
            "LUCENT_RPC_URL": "https://rpc.invalid",
            "LUCENT_HORIZON_URL": "https://horizon.invalid",
            "LUCENT_MANIFEST": str(self.manifest),
            "LUCENT_DEPLOYMENT_PROFILE": str(PROFILE),
            "LUCENT_ADMIN_SOURCE": "admin",
            "LUCENT_ADMIN_ADDRESS": "admin-address",
            "LUCENT_STAR_USD_ISSUER_SOURCE": "issuer",
            "LUCENT_STAR_USD_ISSUER_ADDRESS": "issuer-address",
            "LUCENT_TREASURY_SOURCE": "treasury",
            "LUCENT_TREASURY_ADDRESS": "treasury-address",
            "LUCENT_TROVE_NFT_BASE_URI": "",
            "LUCENT_TROVE_NFT_NAME": "Lucent XLM Trove",
            "LUCENT_TROVE_NFT_SYMBOL": "LUCENTXLM",
            "LUCENT_BOOTSTRAP_COLLATERAL": "50000000000",
            "LUCENT_BOOTSTRAP_BORROWED": "5000000000",
            "LUCENT_BOOTSTRAP_ANNUAL_RATE": "5000000000000",
            "LUCENT_BOOTSTRAP_MAXIMUM_UPFRONT_FEE": "10000000",
            "LUCENT_BOOTSTRAP_MINIMUM_COLLATERAL_RATIO": "180000000000000",
        })

    def tearDown(self):
        self.directory.cleanup()

    def shell(self, body, success=True):
        result = subprocess.run(
            ["bash", "-c", 'set -euo pipefail; source scripts/testnet/common.sh; ' + body],
            cwd=ROOT, env=self.env, text=True, capture_output=True, timeout=20,
        )
        if success:
            self.assertEqual(result.returncode, 0, result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout)
        return result

    def test_approved_inputs_and_explicit_rpc_arguments(self):
        self.env["STELLAR_NETWORK"] = "wrong-network"
        result = self.shell('require_release_inputs; [[ -z "${STELLAR_NETWORK:-}" ]]; printf "%s\\n" "${NETWORK_ARGS[@]}"')
        self.assertIn("--rpc-url\nhttps://rpc.invalid", result.stdout)
        self.assertIn("Public Global Stellar Network ; September 2015", result.stdout)

    def test_missing_inputs_do_not_fall_back_to_testnet(self):
        for field in ("LUCENT_BOOTSTRAP_ANNUAL_RATE", "LUCENT_TROVE_NFT_NAME",
                      "LUCENT_TROVE_NFT_SYMBOL", "LUCENT_RPC_URL"):
            with self.subTest(field=field):
                old = self.env.pop(field)
                self.shell("require_release_inputs", success=False)
                self.env[field] = old

    def test_optional_metadata_uri_reaches_deployment_without_testnet_fallback(self):
        # Execute the deploy script's actual constructor-input assignment in a
        # child shell: preflight must preserve an empty value across phases.
        assignment = next(line for line in (ROOT / "scripts/testnet/deploy.sh").read_text().splitlines()
                          if line.startswith("TROVE_NFT_BASE_URI="))
        child = shlex.quote(assignment + '; printf "%s" "$TROVE_NFT_BASE_URI"')
        for value in (None, "", "https://metadata.example.com/troves/xlm/"):
            with self.subTest(value=value):
                if value is None:
                    self.env.pop("LUCENT_TROVE_NFT_BASE_URI", None)
                else:
                    self.env["LUCENT_TROVE_NFT_BASE_URI"] = value
                self.assertEqual(self.shell("require_release_inputs; bash -c " + child).stdout, value or "")

        self.env["LUCENT_DEPLOYMENT_MODE"] = "testnet"
        self.env.pop("LUCENT_TROVE_NFT_BASE_URI")
        self.assertEqual(self.shell("bash -c " + child).stdout, "https://testnet.lucent.money/troves/xlm/")
        self.env["LUCENT_TROVE_NFT_BASE_URI"] = ""
        self.assertEqual(self.shell("bash -c " + child).stdout, "")

    def test_nonempty_metadata_fallback_still_requires_https_and_trailing_slash(self):
        for value in ("http://metadata.example.com/", "https://metadata.example.com/troves", "invalid"):
            with self.subTest(value=value):
                self.env["LUCENT_TROVE_NFT_BASE_URI"] = value
                self.assertIn("optional NFT base URI", self.shell("require_release_inputs", success=False).stderr)

    def test_metadata_constructor_passes_a_nonempty_json_string_to_cli(self):
        script = (ROOT / "scripts/testnet/deploy.sh").read_text()
        constructor = 'TROVE_NFT="$(deploy_contract' + script.split('TROVE_NFT="$(deploy_contract', 1)[1]
        constructor = constructor.split('\nBRANCH_MANAGER=', 1)[0]
        capture = '''
          REGISTRY=registry TROVE_NFT_NAME='Lucent XLM Trove' TROVE_NFT_SYMBOL=LUCENTXLM
          TROVE_NFT_BASE_URI="$LUCENT_TROVE_NFT_BASE_URI"
          deploy_contract() { python3 -c 'import json,sys; print(json.dumps(sys.argv[1:]))' "$@"; }
        ''' + constructor + '\nprintf "%s" "$TROVE_NFT"'
        for uri in ("", "https://metadata.example.com/troves/xlm/"):
            with self.subTest(uri=uri):
                self.env["LUCENT_TROVE_NFT_BASE_URI"] = uri
                args = json.loads(self.shell(capture).stdout)
                encoded = args[args.index("--base-uri") + 1]
                self.assertTrue(encoded, "Stellar CLI rejects empty argument values")
                self.assertEqual(json.loads(encoded), uri)

    def test_release_renderer_is_required_and_its_binding_is_verified(self):
        # Exercise the real verifier's metadata block without network access.
        script = (ROOT / "scripts/testnet/verify.sh").read_text()
        block = script.split('# Deployments recorded before the on-chain renderer', 1)[1]
        block = block.split('\nexpect_scalar "BorrowerOperations admin"', 1)[0]
        block = '# Deployments recorded before the on-chain renderer' + block
        renderer = "C" + "A" * 55
        body = '''
          TROVE_NFT=nft BRANCH_MANAGER=branch
          expect_scalar() {
            [[ "$1|$2|$3|$4" == "TroveNFT renderer|nft|renderer|''' + renderer + '''" ||
               "$1|$2|$3|$4" == "TroveNFT renderer version|''' + renderer + '''|version|1" ||
               "$1|$2|$3|$4" == "TroveNFT renderer branch|''' + renderer + '''|branch_manager|branch" ]]
            echo "$3"
          }
        ''' + block
        for mode in ("mainnet", "rehearsal"):
            self.env["LUCENT_DEPLOYMENT_MODE"] = mode
            self.manifest.write_text('{"contracts":{}}')
            self.assertIn("requires the on-chain trove NFT renderer", self.shell(body, success=False).stderr)
            self.manifest.write_text(json.dumps({"contracts": {"trove_nft_renderer": {"address": renderer}}}))
            self.assertEqual(self.shell(body).stdout.splitlines(), ["renderer", "version", "branch_manager"])
            self.shell(body.replace('echo "$3"', 'return 1'), success=False)
        self.env["LUCENT_DEPLOYMENT_MODE"] = "testnet"
        self.manifest.write_text('{"contracts":{}}')
        self.assertEqual(self.shell(body).stdout, "")

    def test_rejects_invalid_integer_and_economic_bounds(self):
        for field, values in {
            "BORROWED": ["4999999999", "50000000001", "5.0", "05000000000", "-1"],
            "ANNUAL_RATE": ["499999999999", "250000000000001"],
            "MINIMUM_COLLATERAL_RATIO": ["149999999999999"],
            "COLLATERAL": ["0", "9007199254740992", "9223372036854775808"],
        }.items():
            key = "LUCENT_BOOTSTRAP_" + field
            old = self.env[key]
            for value in values:
                with self.subTest(field=field, value=value):
                    self.env[key] = value
                    self.shell("require_bootstrap_inputs", success=False)
            self.env[key] = old

    def test_plan_is_pinned_before_transactions_and_rejects_changes(self):
        self.shell("pin_bootstrap_plan; pin_bootstrap_plan")
        self.env["LUCENT_BOOTSTRAP_ANNUAL_RATE"] = "6000000000000"
        self.shell("pin_bootstrap_plan", success=False)

    def test_all_release_phases_reject_changed_accounts_asset_or_metadata(self):
        self.manifest.write_text(json.dumps({
            "release": {"pause_guardians": {"registry": None, "branch": None}},
            "accounts": {"admin": "admin-address", "star_usd_issuer": "issuer-address", "treasury": "treasury-address"},
            "assets": {"star_usd": {"code": "starUSD"}},
            "trove_nft": {"base_uri": self.env["LUCENT_TROVE_NFT_BASE_URI"],
                          "name": self.env["LUCENT_TROVE_NFT_NAME"], "symbol": self.env["LUCENT_TROVE_NFT_SYMBOL"]},
        }))
        self.shell("require_release_config_match")
        for field in ("ADMIN_ADDRESS", "STAR_USD_ISSUER_ADDRESS", "TREASURY_ADDRESS",
                      "TROVE_NFT_BASE_URI", "TROVE_NFT_NAME", "TROVE_NFT_SYMBOL", "STAR_USD_ASSET_CODE",
                      "REGISTRY_PAUSE_GUARDIAN_ADDRESS", "BRANCH_PAUSE_GUARDIAN_ADDRESS"):
            key = "LUCENT_" + field
            old = self.env.get(key)
            with self.subTest(field=field):
                self.env[key] = "different"
                self.shell("require_release_config_match", success=False)
            if old is None:
                del self.env[key]
            else:
                self.env[key] = old

    def test_account_preflight_rejects_unfunded_accounts_and_unsafe_issuers(self):
        ready = '''fetch_account() {
          echo '{"flags":{"auth_required":false,"auth_revocable":false,"auth_clawback_enabled":false},
                 "signers":[{"key":"issuer-address","weight":1}]}';
        }; require_release_accounts'''
        self.shell(ready)
        self.shell(ready.replace('echo', 'return 1; echo'), success=False)
        self.shell(ready.replace('"auth_required":false', '"auth_required":true'), success=False)
        self.shell(ready.replace('"weight":1', '"weight":0'))  # locked resume
        self.manifest.unlink()
        self.shell(ready.replace('"weight":1', '"weight":0'), success=False)

    def test_bootstrap_margin_uses_trove_debt_and_rejects_oracle_failure(self):
        body = '''
          TROVE_MANAGER=tm TROVE_NFT=nft BRANCH_MANAGER=bm TROVE_ID=1 ADMIN_ADDRESS=admin
          COLLATERAL=50000000000 BORROWED=5000000000 ANNUAL_RATE=5000000000000
          MAXIMUM_UPFRONT_FEE=10000000 MINIMUM_COLLATERAL_RATIO=180000000000000
          EXPECTED_RECORDED_DEBT=5005000000
          view_contract() {
            case "$2" in
              latest_trove) echo '{"trove":{"id":1,"status":"Active","collateral":"50000000000",
                "annual_interest_rate":"5000000000000","batch_manager":null,"debt":"5005000000"},
                "entire_collateral":"50000000000","entire_debt":"5005000000"}' ;;
              owner_of) echo '\"admin\"' ;;
              fetch_price) echo '{"new_failure":false,"price":{"price":"20000000000000"}}' ;;
              total_collateral_ratio) echo '\"200000000000000\"' ;;
              *) exit 99 ;;
            esac
          }
          source scripts/testnet/bootstrap-state.sh
          verify_bootstrap_trove
          [[ "$VERIFIED_COLLATERAL_RATIO" == 199800199800199 ]]
        '''
        self.shell(body)
        self.shell(body.replace('"price":"20000000000000"', '"price":"17000000000000"'), success=False)
        self.shell(body.replace('"new_failure":false', '"new_failure":true'), success=False)
        self.shell(body.replace('"entire_debt":"5005000000"', '"entire_debt":"6000000000"'), success=False)

    def test_live_price_must_cover_margin_including_fee_ceiling(self):
        self.shell('''BRANCH_MANAGER=branch
          view_contract() { echo '{"new_failure":false,"price":{"price":"20000000000000"}}'; }
          require_bootstrap_price_margin''')
        self.shell('''BRANCH_MANAGER=branch
          view_contract() { echo '{"new_failure":false,"price":{"price":"17000000000000"}}'; }
          require_bootstrap_price_margin''', success=False)
        self.shell('''BRANCH_MANAGER=branch
          view_contract() { echo '{"new_failure":true,"price":{"price":"20000000000000"}}'; }
          require_bootstrap_price_margin''', success=False)

    def test_signer_override_is_checked(self):
        self.shell('stellar() { echo wrong-address; }; resolve_address admin admin-address', success=False)

    def test_treasury_private_key_is_not_a_release_input(self):
        del self.env["LUCENT_TREASURY_SOURCE"]
        self.shell("require_release_inputs")

    def test_completed_handover_requires_its_record(self):
        result = self.shell("require_handover_complete", success=False)
        self.assertIn("complete the multisig admin handover", result.stderr)

    def release_fixture(self):
        self.env.update(LUCENT_CONFIRM_PUBLIC_LAUNCH="yes", LUCENT_CONFIRM_ADMIN_HANDOVER="yes")
        self.manifest.write_text(json.dumps({
            "accounts": {"admin": "admin-address", "treasury": "treasury-address"},
            "governance": {"target": "treasury-address", "current_admin": "admin-address"},
            "steps": {"branch_activated": True, "bootstrap_trove_opened": True, "branch_bootstrapped": True},
        }))
        self.chain = Path(str(self.manifest) + ".chain")
        self.chain.write_text('{"admin":"admin-address","minting":false,"pending":null}')
        self.audit = Path(str(self.manifest) + ".audit")

    def release_phase(self, phase, success=True):
        # Run the actual phase body, replacing only network/CLI boundaries.
        # The signed local rehearsal verifies the real ledger authorization.
        script = (ROOT / ("scripts/mainnet/" + phase + "-impl.sh")).read_text()
        script = '\n'.join(line for line in script.splitlines() if not line.startswith('source "'))
        boundary = r'''
          require_deployment_network() { :; }
          contract_address() { echo "$1"; }
          bash() { [[ "$*" == "$SCRIPT_DIR/verify.sh" ]]; echo verify >>"$MANIFEST.audit"; }
          release_ttl() { [[ "$*" == 'verify --require-bootstrap' ]]; }
          verify_release_bootstrap() { ! step_done public_launch_requested; echo bootstrap >>"$MANIFEST.audit"; }
          verify_governance_authority() { [[ "$(jq -r .admin "$MANIFEST.chain")" == "$1" ]]; }
          view_contract() {
            case "$2" in
              pending_lucent_admin) jq .pending "$MANIFEST.chain" ;;
              lucent_admin|admin) jq .admin "$MANIFEST.chain" ;;
              minting_debt_allowed) jq .minting "$MANIFEST.chain" ;;
              bootstrapping) echo false ;;
              *) exit 99 ;;
            esac
          }
          chain_update() { jq "$1" "$MANIFEST.chain" >"$MANIFEST.chain.tmp"; mv "$MANIFEST.chain.tmp" "$MANIFEST.chain"; }
          release_multisig() {
            case "$*" in
              policy) : ;;
              'transact --step admin_accept')
                [[ "${FIXTURE_PENDING_SIGNATURE:-0}" != 1 ]] || exit 75
                chain_update '.admin="treasury-address" | .pending=null' ;;
              *) exit 99 ;;
            esac
          }
          complete_branch_pause_guardian() { mark_step branch_pause_guardian_configured; }
          invoke_as() {
            [[ "$1 $2 $3" == 'admin collateral_registry propose_lucent_admin' ]] || exit 99
            chain_update '.pending="treasury-address"'
          }
          stellar() {
            case "$1 $2" in
              'keys public-key') echo "${FIXTURE_SIGNER:-admin-address}" ;;
              'contract invoke')
                [[ " $* " == *' --source-account admin '* && " $* " == *' --build-only '* &&
                   " $* " == *' unpause_minting_debt --authority admin-address '* ]] || exit 99
                echo raw ;;
              'tx simulate') [[ "$(cat)" == raw ]]; echo assembled ;;
              'tx hash') [[ "$(cat)" == assembled ]] || exit 99; printf '%064d\n' 1 ;;
              'tx sign')
                [[ " $* " == *' --sign-with-key admin '* && "$(cat)" == assembled ]] || exit 99
                echo signed ;;
              'tx send')
                [[ "$(cat)" == signed ]] || exit 99
                jq -e '.steps.public_launch_requested and .launch.source == .accounts.admin and .launch.unsigned_xdr == "assembled"' "$MANIFEST" >/dev/null
                echo send >>"$MANIFEST.audit"
                [[ "${FIXTURE_SEND_FAILURE:-0}" != 1 ]] || return 1
                chain_update '.minting=true'
                [[ "${FIXTURE_INTERRUPT_AFTER_SEND:-0}" != 1 ]] || return 97 ;;
              *) exit 99 ;;
            esac
          }
        '''
        return self.shell(boundary + '\n' + script, success=success)

    def test_deployer_launch_pins_transaction_before_send_without_multisig_signing(self):
        self.release_fixture()
        self.release_phase("launch")
        manifest = json.loads(self.manifest.read_text())
        self.assertTrue(manifest["steps"]["public_launch"])
        self.assertEqual(manifest["launch"]["source"], "admin-address")
        self.assertEqual(manifest["launch"]["hash"], "1".zfill(64))
        self.assertNotIn("signing", manifest)
        self.assertEqual(self.audit.read_text().splitlines().count("send"), 1)

    def test_deployer_launch_recovers_lost_response_without_resubmission(self):
        self.release_fixture()
        self.env["FIXTURE_INTERRUPT_AFTER_SEND"] = "1"
        self.release_phase("launch", success=False)
        self.assertNotIn("public_launch", json.loads(self.manifest.read_text())["steps"])
        del self.env["FIXTURE_INTERRUPT_AFTER_SEND"]
        self.release_phase("launch")
        self.assertEqual(self.audit.read_text().splitlines().count("send"), 1)
        self.assertTrue(json.loads(self.manifest.read_text())["steps"]["public_launch"])

    def test_failed_or_paused_unresolved_launch_cannot_send_again_or_handover(self):
        for failure in ("FIXTURE_SEND_FAILURE", "FIXTURE_INTERRUPT_AFTER_SEND"):
            with self.subTest(failure=failure):
                self.release_fixture()
                self.audit.unlink(missing_ok=True)
                self.env[failure] = "1"
                self.release_phase("launch", success=False)
                del self.env[failure]
                self.chain.write_text('{"admin":"admin-address","minting":false,"pending":null}')
                self.assertIn("prior launch attempt is unresolved", self.release_phase("launch", success=False).stderr)
                self.assertIn("complete and record deployer launch", self.release_phase("handover", success=False).stderr)
                self.assertEqual(self.audit.read_text().splitlines().count("send"), 1)

    def test_launch_requires_confirmation_correct_signer_and_unchanged_authority(self):
        for failure in ("confirmation", "signer", "authority", "proposal", "handover", "bootstrap"):
            with self.subTest(failure=failure):
                self.release_fixture()
                self.env.pop("FIXTURE_SIGNER", None)
                if failure == "confirmation":
                    self.env["LUCENT_CONFIRM_PUBLIC_LAUNCH"] = ""
                elif failure == "signer":
                    self.env["FIXTURE_SIGNER"] = "another-wallet"
                elif failure in ("authority", "proposal"):
                    chain = json.loads(self.chain.read_text())
                    chain["admin" if failure == "authority" else "pending"] = "treasury-address"
                    self.chain.write_text(json.dumps(chain))
                else:
                    manifest = json.loads(self.manifest.read_text())
                    manifest["steps"]["admin_handover_requested" if failure == "handover" else "branch_bootstrapped"] = failure == "handover"
                    self.manifest.write_text(json.dumps(manifest))
                self.release_phase("launch", success=False)
                self.assertNotIn("launch", json.loads(self.manifest.read_text()))

    def test_handover_requires_completed_launch_and_preserves_both_pause_states(self):
        self.release_fixture()
        self.release_phase("handover", success=False)
        for minting in (True, False):
            with self.subTest(minting=minting):
                self.release_fixture()
                self.release_phase("launch")
                chain = json.loads(self.chain.read_text())
                chain["minting"] = minting
                self.chain.write_text(json.dumps(chain))
                self.release_phase("handover")
                self.release_phase("handover")
                self.release_phase("launch")
                self.assertEqual(json.loads(self.chain.read_text())["minting"], minting)
                manifest = json.loads(self.manifest.read_text())
                self.assertTrue(manifest["steps"]["admin_handover_accepted"])
                self.assertEqual(manifest["governance"]["current_admin"], "treasury-address")

    def test_handover_can_wait_for_signatures_after_launch_without_reopening_a_pause(self):
        self.release_fixture()
        self.release_phase("launch")
        self.env["FIXTURE_PENDING_SIGNATURE"] = "1"
        result = self.release_phase("handover", success=False)
        self.assertEqual(result.returncode, 75)
        self.chain.write_text('{"admin":"admin-address","minting":false,"pending":"treasury-address"}')
        self.release_phase("launch")
        del self.env["FIXTURE_PENDING_SIGNATURE"]
        self.release_phase("handover")
        self.assertFalse(json.loads(self.chain.read_text())["minting"])

    def test_forged_launch_record_cannot_authorize_handover(self):
        self.release_fixture()
        self.release_phase("launch")
        manifest = json.loads(self.manifest.read_text())
        manifest["launch"]["hash"] = "2".zfill(64)
        self.manifest.write_text(json.dumps(manifest))
        self.assertIn("hash mismatch", self.release_phase("handover", success=False).stderr)

    def test_current_admin_is_separate_from_deployer_and_restricted_to_plan(self):
        manifest = {"accounts": {"admin": "original", "treasury": "multisig"},
                    "governance": {"target": "multisig", "current_admin": "original"}}
        self.manifest.write_text(json.dumps(manifest))
        self.assertEqual(self.shell("release_admin").stdout.strip(), "original")
        manifest["governance"]["current_admin"] = "multisig"
        self.manifest.write_text(json.dumps(manifest))
        self.assertEqual(self.shell("release_admin").stdout.strip(), "multisig")
        manifest["governance"]["current_admin"] = "unexpected"
        self.manifest.write_text(json.dumps(manifest))
        self.shell("release_admin", success=False)

    def test_governance_verifier_respects_stability_pool_abi_and_checks_every_admin(self):
        self.manifest.write_text(json.dumps({"release": {"pause_guardians": {"registry": None, "branch": None}}}))
        body = '''
          contract_address() { echo "$1"; }
          require_contract_address() { :; }
          view_contract() {
            case "$2" in
              admin|lucent_admin|registry_admin|pause_guardian) echo '\"multisig\"' ;;
              upgrade_timelock)
                [[ "$1" != stability_pool ]] || exit 99
                echo 604800 ;;
              pending_upgrade) echo null ;;
              *) exit 99 ;;
            esac
          }
          verify_governance_authority multisig
        '''
        self.shell(body)
        for role in ("collateral_registry", "star_usd_controller", "branch_registration_coordinator",
                     "active_pool", "default_pool", "coll_surplus_pool", "stability_pool",
                     "sorted_troves", "trove_manager", "trove_nft", "borrower_operations",
                     "branch_manager", "xlm_usd_price_feed"):
            with self.subTest(role=role):
                altered = body.replace('case "$2" in',
                    'if [[ "$1" == ' + role + ' ]]; then echo \'"former-admin"\'; return; fi; case "$2" in')
                self.shell(altered, success=False)
        self.shell(body.replace("echo 604800", "echo 1"), success=False)
        self.shell(body.replace("pending_upgrade) echo null", "pending_upgrade) echo '{}'"), success=False)

    def test_wrong_network_rejected_before_any_stellar_operation(self):
        self.manifest.unlink()
        result = self.shell('''
          curl() { echo '{"result":{"passphrase":"wrong"},"network_passphrase":"wrong"}'; }
          stellar() { echo UNEXPECTED_TRANSACTION; exit 99; }
          require_release_network
        ''', success=False)
        self.assertIn("network identity mismatch", result.stderr)
        self.assertNotIn("UNEXPECTED_TRANSACTION", result.stdout)

    def test_mainnet_rejects_local_mode_and_insecure_endpoints(self):
        self.env["LUCENT_RPC_URL"] = "http://localhost:18000"
        self.shell("require_release_inputs", success=False)
        self.env["LUCENT_RPC_URL"] = "https://rpc.invalid"
        self.env["LUCENT_NETWORK"] = "local"
        self.shell("require_release_inputs", success=False)

    def test_rehearsal_cannot_use_remote_endpoints(self):
        self.env["LUCENT_DEPLOYMENT_MODE"] = "rehearsal"
        self.env["LUCENT_NETWORK"] = "local"
        # Structural profile check is separate from endpoint routing.
        self.shell("validate_deployment_profile() { :; }; require_release_inputs", success=False)

    def test_completed_binding_recovers_without_a_second_transaction(self):
        self.shell('''
          view_contract() { echo '"registry"'; }
          invoke_as() { echo UNEXPECTED_TRANSACTION; exit 99; }
          invoke_admin_step controller_registry_bound controller set_collateral_registry --registry registry
          invoke_admin_step controller_registry_bound controller set_collateral_registry --registry registry
        ''')
        self.assertTrue(json.loads(self.manifest.read_text())["steps"]["controller_registry_bound"])

    def test_different_binding_never_marked_complete(self):
        self.shell('''
          view_contract() { echo '"wrong-registry"'; }
          invoke_as() { exit 99; }
          invoke_admin_step controller_registry_bound controller set_collateral_registry --registry registry
        ''', success=False)
        self.assertEqual(json.loads(self.manifest.read_text())["steps"], {})

    def test_failed_transaction_never_recorded_complete(self):
        self.shell('''
          view_contract() { return 1; }
          invoke_as() { return 1; }
          invoke_admin_step controller_registry_bound controller set_collateral_registry --registry registry
        ''', success=False)
        self.assertEqual(json.loads(self.manifest.read_text())["steps"], {})

    def test_recorded_binding_must_still_exist(self):
        self.manifest.write_text('{"steps":{"controller_registry_bound":true}}')
        self.shell('''
          view_contract() { return 1; }
          invoke_as() { exit 99; }
          invoke_admin_step controller_registry_bound controller set_collateral_registry --registry registry
        ''', success=False)

    def test_readback_must_succeed_after_transaction(self):
        self.shell('''
          view_contract() { return 1; }
          invoke_as() { return 0; }
          invoke_admin_step controller_registry_bound controller set_collateral_registry --registry registry
        ''', success=False)
        self.assertEqual(json.loads(self.manifest.read_text())["steps"], {})

    def test_read_transport_errors_retry_without_sending(self):
        result = self.shell('''
          stellar() {
            [[ " $* " == *" --send=no "* ]] || exit 99
            count=$(cat "${MANIFEST}.calls" 2>/dev/null || echo 0)
            count=$((count + 1)); echo "$count" >"${MANIFEST}.calls"
            if [[ "$count" -lt 3 ]]; then echo 'connection reset' >&2; return 1; fi
            echo '"ready"'
          }
          sleep() { :; }
          view_contract contract admin
        ''')
        self.assertEqual(result.stdout.strip(), '"ready"')
        self.assertEqual(Path(str(self.manifest) + ".calls").read_text().strip(), "3")

    def test_contract_rejection_is_not_retried(self):
        self.shell('''
          stellar() {
            echo call >>"${MANIFEST}.calls"
            echo 'HostError: unauthorized' >&2
            return 1
          }
          view_contract contract admin
        ''', success=False)
        self.assertEqual(Path(str(self.manifest) + ".calls").read_text().splitlines(), ["call"])


    def guardian_plan(self):
        self.env["LUCENT_REGISTRY_PAUSE_GUARDIAN_ADDRESS"] = public(1)
        self.env["LUCENT_BRANCH_PAUSE_GUARDIAN_ADDRESS"] = public(2)
        self.env["LUCENT_ADMIN_ADDRESS"] = public(2)
        self.env["LUCENT_TREASURY_ADDRESS"] = public(3)
        manifest = {"accounts": {"admin": public(2), "treasury": public(3)},
                    "release": {"pause_guardians": {"registry": public(1), "branch": public(2)}},
                    "steps": {}}
        self.manifest.write_text(json.dumps(manifest))
        return manifest

    def test_existing_guardian_inputs_and_immutable_plan(self):
        self.guardian_plan()
        self.manifest.write_text('{"steps":{}}')
        self.shell("require_release_inputs; pin_release_manifest; pin_release_manifest")
        plan = json.loads(self.manifest.read_text())["release"]["pause_guardians"]
        self.assertEqual(plan, {"registry": public(1), "branch": public(2)})
        self.env["LUCENT_BRANCH_PAUSE_GUARDIAN_ADDRESS"] = public(4)
        self.shell("require_release_inputs; pin_release_manifest", success=False)
        for key in ("LUCENT_REGISTRY_PAUSE_GUARDIAN_ADDRESS", "LUCENT_BRANCH_PAUSE_GUARDIAN_ADDRESS"):
            for invalid in ("bad", public(1)[:-1] + "A", "S-secret", "issuer-address"):
                with self.subTest(key=key, value=invalid):
                    self.env[key] = invalid
                    self.shell("require_release_inputs", success=False)
            self.env[key] = public(1)
        self.env["LUCENT_REGISTRY_PAUSE_GUARDIAN_ADDRESS"] = public(2)
        self.shell("require_release_inputs", success=False)
        self.env["LUCENT_REGISTRY_PAUSE_GUARDIAN_ADDRESS"] = public(1)
        self.env["LUCENT_PAUSE_GUARDIANS"] = "[]"
        self.shell("require_release_inputs", success=False)

    def test_registry_guardian_setup_and_interrupted_write_recovery(self):
        self.guardian_plan()
        body = '''
          ADMIN_ADDRESS="$LUCENT_ADMIN_ADDRESS"; ADMIN_SOURCE=deployer
          fixture_guardian="$LUCENT_ADMIN_ADDRESS"
          contract_address() { echo "$1"; }
          view_contract() {
            if [[ "$2" == lucent_admin ]]; then jq -cn --arg value "$LUCENT_ADMIN_ADDRESS" '$value';
            else jq -cn --arg value "$fixture_guardian" '$value'; fi
          }
          invoke_as() {
            [[ "$1" == deployer && "$3" == set_pause_guardian && "$4" == --admin && "$6" == --new-guardian ]]
            fixture_guardian="$LUCENT_REGISTRY_PAUSE_GUARDIAN_ADDRESS"
          }
          configure_registry_pause_guardian
          invoke_as() { echo UNEXPECTED; exit 99; }
          configure_registry_pause_guardian
          manifest_update 'del(.steps.registry_pause_guardian_configured)'
          configure_registry_pause_guardian
        '''
        self.shell(body)
        self.assertTrue(json.loads(self.manifest.read_text())["steps"]["registry_pause_guardian_configured"])
        self.shell(body.replace('fixture_guardian="$LUCENT_ADMIN_ADDRESS"', 'fixture_guardian="$LUCENT_TREASURY_ADDRESS"'), success=False)

    def test_branch_guardian_requires_multisig_after_acceptance_and_never_regrants(self):
        self.guardian_plan()
        body = '''
          fixture_guardian="$LUCENT_TREASURY_ADDRESS"
          contract_address() { echo "$1"; }
          view_contract() {
            if [[ "$2" == admin ]]; then jq -cn --arg value "$LUCENT_TREASURY_ADDRESS" '$value';
            else jq -cn --arg value "$fixture_guardian" '$value'; fi
          }
          release_multisig() {
            [[ "$*" == 'transact --step branch_guardian' ]]
            fixture_guardian="$LUCENT_BRANCH_PAUSE_GUARDIAN_ADDRESS"
          }
          complete_branch_pause_guardian
          release_multisig() { echo UNEXPECTED; exit 99; }
          complete_branch_pause_guardian
          manifest_update 'del(.steps.branch_pause_guardian_configured)'
          complete_branch_pause_guardian
        '''
        self.shell(body)
        self.assertTrue(json.loads(self.manifest.read_text())["steps"]["branch_pause_guardian_configured"])
        self.shell(body, success=False)  # On-chain admin default now means revoked.
        self.guardian_plan()
        self.shell(body.replace('$LUCENT_TREASURY_ADDRESS', '$LUCENT_ADMIN_ADDRESS'), success=False)

    def test_pending_guardian_signature_does_not_finish_handover(self):
        self.guardian_plan()
        result = self.shell('''
          contract_address() { echo "$1"; }
          view_contract() { jq -cn --arg value "$LUCENT_TREASURY_ADDRESS" '$value'; }
          release_multisig() { exit 75; }
          complete_branch_pause_guardian
        ''', success=False)
        self.assertEqual(result.returncode, 75)
        self.assertFalse(json.loads(self.manifest.read_text())["steps"].get("branch_pause_guardian_configured", False))

    def test_guardian_verification_tracks_pre_and_post_handover_roles(self):
        self.guardian_plan()
        body = '''
          fixture_branch="$LUCENT_ADMIN_ADDRESS"
          fixture_registry="$LUCENT_REGISTRY_PAUSE_GUARDIAN_ADDRESS"
          contract_address() { echo "$1"; }
          view_contract() {
            if [[ "$1" == collateral_registry ]]; then jq -cn --arg value "$fixture_registry" '$value';
            else jq -cn --arg value "$fixture_branch" '$value'; fi
          }
          verify_release_pause_guardians "$LUCENT_ADMIN_ADDRESS"
          fixture_branch="$LUCENT_TREASURY_ADDRESS"
          verify_release_pause_guardians "$LUCENT_TREASURY_ADDRESS"
          fixture_branch="$LUCENT_BRANCH_PAUSE_GUARDIAN_ADDRESS"
          mark_step branch_pause_guardian_configured
          verify_release_pause_guardians "$LUCENT_TREASURY_ADDRESS"
        '''
        self.shell(body)
        self.guardian_plan()
        self.shell(body + 'fixture_branch="$LUCENT_TREASURY_ADDRESS"; verify_release_pause_guardians "$LUCENT_TREASURY_ADDRESS"', success=False)
        self.guardian_plan()
        self.shell(body + 'fixture_registry="$LUCENT_TREASURY_ADDRESS"; verify_release_pause_guardians "$LUCENT_TREASURY_ADDRESS"', success=False)

    def test_completed_acceptance_input_is_discarded_but_new_input_is_preserved(self):
        self.manifest.write_text(json.dumps({"signing": {"admin_accept": {"hash": "accepted"}}}))
        signed = Path(self.directory.name) / "signed.xdr"
        signed.write_text("fixture")
        self.env["LUCENT_SIGNED_TRANSACTION_FILE"] = str(signed)
        self.shell('''
          NETWORK_ARGS=(--rpc-url unused); stellar() { echo accepted; }
          discard_completed_acceptance_input
          [[ -z "${LUCENT_SIGNED_TRANSACTION_FILE:-}" ]]
        ''')
        self.shell('''
          NETWORK_ARGS=(--rpc-url unused); stellar() { echo new-guardian-transaction; }
          discard_completed_acceptance_input
          [[ -n "$LUCENT_SIGNED_TRANSACTION_FILE" ]]
        ''')


if __name__ == "__main__":
    unittest.main()
