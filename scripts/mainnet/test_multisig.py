"""Offline signing-policy and signed-envelope boundaries; real auth is rehearsed."""
import base64
import binascii
import copy
import unittest

from multisig import check_signed, describe, ledger_account, request_is_current, require_refresh_safe, signing_policy, unresolved_launch


def public(byte):
    data = bytes([48]) + bytes([byte]) * 32
    return base64.b32encode(data + binascii.crc_hqx(data, 0).to_bytes(2, "little")).decode()


class Multisig(unittest.TestCase):
    def setUp(self):
        self.account = {"thresholds": {"low_threshold": 1, "med_threshold": 2, "high_threshold": 2},
                        "signers": [{"key": public(i), "weight": 1, "type": "ed25519_public_key"} for i in range(3)]}

    def test_two_of_three_and_disabled_master(self):
        expected = signing_policy(self.account)
        self.account["signers"].append({"key": public(9), "weight": 0, "type": "ed25519_public_key"})
        self.assertEqual(expected, signing_policy(self.account))

    def test_ledger_policy_includes_master_weight_and_sequence(self):
        entry = {"account_id": public(0), "thresholds": "01010202", "seq_num": "99",
                 "signers": [{"key": public(i), "weight": 1} for i in (1, 2)]}
        account = ledger_account(entry, public(0))
        self.assertEqual(account["sequence"], "99")
        self.assertEqual(signing_policy(account), signing_policy(self.account))
        with self.assertRaises(ValueError):
            ledger_account(entry, public(1))

    def test_rejects_single_signer_bypass(self):
        self.account["signers"][0]["weight"] = 2
        with self.assertRaisesRegex(ValueError, "single signer"):
            signing_policy(self.account)

    def test_rejects_single_signer_policy_change(self):
        self.account["thresholds"]["high_threshold"] = 1
        with self.assertRaises(ValueError):
            signing_policy(self.account)

    def test_rejects_unreachable_threshold(self):
        self.account["thresholds"]["high_threshold"] = 4
        with self.assertRaisesRegex(ValueError, "unreachable"):
            signing_policy(self.account)

    def test_rejects_hash_preimage_and_preauthorized_signers(self):
        for kind in ("sha256_hash", "preauth_tx"):
            self.account["signers"][0]["type"] = kind
            with self.assertRaises(ValueError):
                signing_policy(self.account)

    def test_policy_detects_changed_weights_keys_and_thresholds(self):
        policy = signing_policy(self.account)
        changed = copy.deepcopy(self.account)
        changed["signers"][0]["key"] = public(9)
        self.assertNotEqual(policy, signing_policy(changed))
        changed = copy.deepcopy(self.account)
        changed["thresholds"]["high_threshold"] = 3
        self.assertNotEqual(policy, signing_policy(changed))

    def test_signer_order_does_not_change_policy(self):
        expected = signing_policy(self.account)
        self.account["signers"].reverse()
        self.assertEqual(expected, signing_policy(self.account))

    def test_invalid_key_checksum(self):
        self.account["signers"][0]["key"] = "G" + "A" * 55
        with self.assertRaises(ValueError):
            signing_policy(self.account)

    def envelope(self):
        return {"tx": {"tx": {"source_account": public(0), "fee": 100,
                              "seq_num": "2", "operations": ["reviewed-operation"],
                              "cond": {"time": {"max_time": "100"}}}, "signatures": []}}

    def signed(self):
        value = self.envelope()
        value["tx"]["signatures"] = [{"signature": "first"}, {"signature": "second"}]
        return value

    def test_exact_envelope_with_added_signatures(self):
        check_signed(self.envelope(), self.signed())

    def test_rejects_changed_body_fields(self):
        for key, value in (("source_account", public(1)), ("fee", 200), ("seq_num", "3"),
                           ("operations", ["another-operation"]), ("cond", "none")):
            with self.subTest(key=key):
                signed = self.signed()
                signed["tx"]["tx"][key] = value
                with self.assertRaisesRegex(ValueError, "differs"):
                    check_signed(self.envelope(), signed)

    def test_rejects_fee_bump_and_missing_or_duplicate_signatures(self):
        with self.assertRaises(ValueError):
            check_signed(self.envelope(), {"fee_bump": self.signed()})
        for signatures in ([], [{"signature": "one"}], [{"signature": "one"}] * 2):
            signed = self.signed()
            signed["tx"]["signatures"] = signatures
            with self.assertRaises(ValueError):
                check_signed(self.envelope(), signed)

    def test_expiry_and_sequence_guards(self):
        request_is_current({"expires_at": 100}, {"seq_num": "5"}, "4", 99)
        with self.assertRaisesRegex(ValueError, "expired"):
            request_is_current({"expires_at": 100}, {"seq_num": "5"}, "4", 100)
        with self.assertRaisesRegex(ValueError, "sequence changed"):
            request_is_current({"expires_at": 100}, {"seq_num": "5"}, "5", 99)

    def test_admin_operations_are_bound_to_treasury_and_expected_contracts(self):
        manifest = {"accounts": {"treasury": public(1), "admin": public(0)},
                    "contracts": {"collateral_registry": {"address": "registry"},
                                  "branch_manager": {"address": "branch"}}}
        accept = describe(manifest, "admin_accept")
        self.assertEqual((accept["source"], accept["value"]), (public(1), public(1)))
        self.assertEqual((accept["contract"], accept["method"]), ("registry", "accept_lucent_admin"))
        with self.assertRaises(KeyError):
            describe(manifest, "public_launch")  # Deployer signs launch directly.

    def test_branch_guardian_request_uses_existing_method_and_pinned_deployer(self):
        manifest = {"accounts": {"treasury": public(3), "admin": public(2)},
                    "release": {"pause_guardians": {"registry": public(1), "branch": public(2)}},
                    "contracts": {"branch_manager": {"address": "branch"}}}
        self.assertEqual(describe(manifest, "branch_guardian"), {
            "source": public(3), "contract": "branch", "method": "set_pause_guardian",
            "argument": "admin-address", "value": public(3), "new_guardian": public(2)})
        manifest["release"]["pause_guardians"]["branch"] = public(4)
        self.assertEqual(describe(manifest, "branch_guardian")["new_guardian"], public(4))
        manifest["release"]["pause_guardians"]["branch"] = None
        self.assertEqual(describe(manifest, "branch_guardian")["new_guardian"], public(3))
        manifest["release"]["pause_guardians"]["branch"] = "S-secret"
        with self.assertRaises(ValueError):
            describe(manifest, "branch_guardian")

    def test_refresh_requires_expiry_or_consumed_sequence_and_no_success(self):
        request, tx = {"expires_at": 100}, {"seq_num": "5"}
        require_refresh_safe(request, tx, "4", 101, "NOT_FOUND", False)
        require_refresh_safe(request, tx, "5", 50, "FAILED", False)
        require_refresh_safe(request, tx, "6", 50, "NOT_FOUND", False)
        for sequence, now, status, launch in (("4", 50, "NOT_FOUND", False),
                                               ("5", 101, "SUCCESS", False),
                                               ("5", 101, "PENDING", False),
                                               ("5", 101, "FAILED", True)):
            with self.assertRaises(ValueError):
                require_refresh_safe(request, tx, sequence, now, status, launch)

    def test_completed_launch_allows_refreshing_later_multisig_requests(self):
        manifest = {"steps": {"public_launch_requested": True}}
        self.assertTrue(unresolved_launch(manifest))
        with self.assertRaisesRegex(ValueError, "resolve the previous launch"):
            require_refresh_safe({"expires_at": 100}, {"seq_num": "5"}, "4", 101, "NOT_FOUND", unresolved_launch(manifest))
        manifest["steps"]["public_launch"] = True
        self.assertFalse(unresolved_launch(manifest))
        require_refresh_safe({"expires_at": 100}, {"seq_num": "5"}, "4", 101, "NOT_FOUND", unresolved_launch(manifest))


if __name__ == "__main__":
    unittest.main()
