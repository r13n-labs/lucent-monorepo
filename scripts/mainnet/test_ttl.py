"""Offline TTL scope/recovery tests; real paid extensions run in the rehearsal."""
import base64
import binascii
import contextlib
import copy
import io
import json
from pathlib import Path
import struct
import tempfile
import unittest

import ttl


def strkey(version, number):
    raw = bytes([version]) + bytes([number]) * 32
    return base64.b32encode(raw + struct.pack("<H", binascii.crc_hqx(raw, 0))).decode()


def manifest():
    roles = sorted(ttl.ROLES | {"xlm_usd_price_feed"})
    return {
        "schema_version": 14, "release": {"flow": "deployer-launch-v1", "mode": "rehearsal", "network_passphrase": ttl.LOCAL},
        "price_feed": {"kind": "production_sep40"}, "accounts": {"admin": strkey(48, 2)},
        "contracts": {r: {"address": strkey(16, i + 3), "wasm_hash": bytes([i + 3] * 32).hex()} for i, r in enumerate(roles)},
        "assets": {"star_usd": {"sac": strkey(16, 30)}, "native_xlm_sac": strkey(16, 31)},
        "steps": {}, "bootstrap": {"trove_id": 1, "owner": strkey(48, 2)},
    }


class FakeRpc:
    def __init__(self, m):
        self.ledger = 100
        self.max_ttl = 1000
        self.data = {}
        self.calls = []
        for target in ttl.inventory(m, "bootstrap"):
            if target["required"]:
                self.add(target)

    def add(self, target):
        self.data[ttl.canonical(target["key_json"])] = {
            "keyJson": target["key_json"], "liveUntilLedgerSeq": self.ledger + 100,
            "dataJson": {"contract_data": {"val": {"contract_instance": {"executable": target["executable"]}}}},
        }

    def maximum(self):
        return self.max_ttl, self.ledger

    def entries(self, targets):
        keys = {ttl.canonical(t["key_json"]) for t in targets}
        return {k: copy.deepcopy(v) for k, v in self.data.items() if k in keys}, self.ledger

    def submit(self, target, offset):
        if offset >= self.max_ttl:
            raise ValueError("extension exceeds network maximum")
        self.calls.append(target["key_xdr"])
        self.ledger += 1
        self.data[ttl.canonical(target["key_json"])]["liveUntilLedgerSeq"] = self.ledger + offset


class DeploymentTtl(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.path = Path(self.directory.name) / "manifest.json"
        self.m = manifest()
        self.rpc = FakeRpc(self.m)
        self.path.write_text(json.dumps(self.m))
        self.silence = contextlib.redirect_stdout(io.StringIO())
        self.silence.__enter__()

    def tearDown(self):
        self.silence.__exit__(None, None, None)
        self.directory.cleanup()

    def extend(self, phase="deploy", submit=None):
        ttl.extend(self.path, self.m, phase, self.rpc, submit or self.rpc.submit)

    def bootstrap(self):
        self.extend()
        self.m["steps"]["branch_bootstrapped"] = True
        self.extend("bootstrap")

    def test_golden_sdk_xdr_keys(self):
        c = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526"
        g = "GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA"
        self.assertEqual(ttl.data_target("instance", c)["key_xdr"], "AAAABgAAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQAAABQAAAAB")
        target = ttl.data_target("balance", c, ttl.enum_key("Balance", {"address": g}))
        self.assertEqual(target["key_xdr"], "AAAABgAAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQAAABAAAAABAAAAAgAAAA8AAAAHQmFsYW5jZQAAAAASAAAAAAAAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgAAAAE=")
        with self.assertRaisesRegex(ValueError, "checksum"):
            ttl.address(c[:-1] + "A")

    def test_complete_static_inventory_and_optional_balances(self):
        self.assertEqual(len(ttl.inventory(self.m, "deploy")), 30)
        initial = ttl.inventory(self.m, "bootstrap")
        self.assertEqual(sum(t["required"] for t in initial), 35)
        optional = next(t for t in initial if not t["required"])
        self.rpc.add(optional)
        self.bootstrap()
        self.assertEqual(self.m["ttl"]["bootstrap"]["entry_count"], 36)
        ttl.verify(self.m, self.rpc, require_bootstrap=True)

    def test_maximum_minus_one_and_repeated_execution_is_free(self):
        self.extend()
        self.assertEqual(self.m["ttl"]["deploy"]["target_live_until"], 1099)
        self.assertEqual(len(self.rpc.calls), 30)
        self.extend()
        self.assertEqual(len(self.rpc.calls), 30)

    def test_interruption_after_success_reads_back_without_paying_twice(self):
        def interrupted(target, offset):
            self.rpc.submit(target, offset)
            raise RuntimeError("process stopped after success")
        with self.assertRaises(RuntimeError):
            self.extend(submit=interrupted)
        self.m = json.loads(self.path.read_text())
        self.assertFalse(self.m["ttl"]["deploy"]["verified"])
        completed_key = self.rpc.calls[0]
        self.extend()
        self.assertEqual(self.rpc.calls.count(completed_key), 1)
        self.assertEqual(len(self.rpc.calls), 30)

    def test_missing_or_wrong_executable_fails_before_paying(self):
        first = ttl.inventory(self.m, "deploy")[0]
        key = ttl.canonical(first["key_json"])
        entry = self.rpc.data.pop(key)
        with self.assertRaisesRegex(ValueError, "missing/archived"):
            self.extend()
        self.rpc.data[key] = entry
        entry["dataJson"]["contract_data"]["val"]["contract_instance"]["executable"] = "stellar_asset"
        with self.assertRaisesRegex(ValueError, "executable mismatch"):
            self.extend()
        self.assertEqual(self.rpc.calls, [])

    def test_false_success_or_archived_entry_never_gets_verified(self):
        with self.assertRaisesRegex(ValueError, "below recorded"):
            self.extend(submit=lambda target, offset: None)
        self.assertFalse(json.loads(self.path.read_text())["ttl"]["deploy"]["verified"])
        key = next(iter(self.rpc.data))
        self.rpc.data[key]["liveUntilLedgerSeq"] = 0
        with self.assertRaisesRegex(ValueError, "expired"):
            self.extend()

    def test_launch_requires_bootstrap_proof_and_rejects_omissions(self):
        self.extend()
        self.m["steps"]["branch_bootstrapped"] = True
        ttl.verify(self.m, self.rpc, allow_pending_bootstrap=True)
        with self.assertRaisesRegex(ValueError, "missing verified bootstrap"):
            ttl.verify(self.m, self.rpc, require_bootstrap=True)
        self.extend("bootstrap")
        self.m["ttl"]["bootstrap"]["keys"].pop()
        with self.assertRaisesRegex(ValueError, "omits required"):
            ttl.verify(self.m, self.rpc, require_bootstrap=True)

    def test_late_launch_recovery_allows_burned_initial_position(self):
        self.bootstrap()
        target = next(t for t in ttl.inventory(self.m, "bootstrap") if t["label"] == "trove_nft Owner")
        del self.rpc.data[ttl.canonical(target["key_json"])]
        with self.assertRaisesRegex(ValueError, "missing/archived"):
            ttl.verify(self.m, self.rpc, require_bootstrap=True)
        self.m["steps"]["public_launch_requested"] = True
        ttl.verify(self.m, self.rpc, require_bootstrap=True)
        with self.assertRaisesRegex(ValueError, "pre-launch only"):
            self.extend("bootstrap")

    def test_changed_network_maximum_replans_and_preserves_previous_evidence(self):
        self.extend()
        self.rpc.max_ttl = 1500
        self.extend()
        self.assertEqual(self.m["ttl"]["deploy"]["max_entry_ttl"], 1500)
        self.assertEqual(self.m["ttl_history"][0]["max_entry_ttl"], 1000)

    def test_wrong_network_and_external_rehearsal_endpoints(self):
        self.assertEqual(ttl.environment(self.m, "http://127.0.0.1:18001/rpc", "rehearsal"), ttl.LOCAL)
        for url in ["https://mainnet.sorobanrpc.com", "http://127.0.0.1.evil:8000", "http://user:pw@localhost:8000", "http://localhost"]:
            with self.assertRaises(ValueError):
                ttl.environment(self.m, url, "rehearsal")
        with self.assertRaisesRegex(ValueError, "network mismatch"):
            ttl.environment(self.m, "https://mainnet.sorobanrpc.com", "mainnet")
        self.m["release"]["flow"] = "separate-launch-v1"
        with self.assertRaisesRegex(ValueError, "network mismatch"):
            ttl.environment(self.m, "http://127.0.0.1:18001/rpc", "rehearsal")

    def test_lowered_or_forged_recorded_target_is_rejected(self):
        self.extend()
        self.m["ttl"]["deploy"]["target_live_until"] -= 1
        with self.assertRaisesRegex(ValueError, "invalid maximum-TTL plan"):
            ttl.verify(self.m, self.rpc)
        with self.assertRaisesRegex(ValueError, "invalid maximum-TTL plan"):
            self.extend()


if __name__ == "__main__":
    unittest.main()
