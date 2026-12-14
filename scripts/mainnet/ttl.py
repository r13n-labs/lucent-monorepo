#!/usr/bin/env python3
"""Maximum-TTL release steps. Signing stays in Stellar CLI; no secret keys here."""
import argparse
import base64
import binascii
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import urllib.parse
import urllib.request

PUBLIC = "Public Global Stellar Network ; September 2015"
LOCAL = "Standalone Network ; February 2017"
ROLES = {
    "collateral_registry", "star_usd_controller", "active_pool", "default_pool",
    "coll_surplus_pool", "stability_pool", "trove_manager", "sorted_troves",
    "borrower_operations", "trove_nft", "trove_nft_renderer", "branch_manager",
    "branch_registration_coordinator",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def u32(value):
    require(type(value) is int and 0 <= value <= 0xffffffff, "invalid u32")
    return struct.pack(">I", value)


def b64(value):
    return base64.b64encode(value).decode()


def address(value):
    """Only the G/C StrKeys used by this release; validate CRC before XDR encoding."""
    raw = base64.b32decode(value)
    require(len(raw) == 35 and raw[0] in (16, 48), "expected G/C address")
    require(raw[-2:] == struct.pack("<H", binascii.crc_hqx(raw[:-2], 0)), "invalid StrKey checksum")
    return (u32(1) if raw[0] == 16 else u32(0) + u32(0)) + raw[1:33]


def scval(value):
    # Fixed, reviewed storage-key subset; this is not a general XDR codec.
    if value == "ledger_key_contract_instance":
        return u32(20)
    if "symbol" in value:
        data = value["symbol"].encode("ascii")
        return u32(15) + u32(len(data)) + data + bytes((-len(data)) % 4)
    if "address" in value:
        return u32(18) + address(value["address"])
    if "u32" in value:
        return u32(3) + u32(value["u32"])
    if "u64" in value:
        return u32(5) + struct.pack(">Q", int(value["u64"]))
    if "vec" in value:
        return u32(16) + u32(1) + u32(len(value["vec"])) + b"".join(map(scval, value["vec"]))
    raise ValueError("unsupported storage key")


def data_target(label, contract, key="ledger_key_contract_instance", required=True, executable=None):
    require(contract.startswith("C"), "contract address must be C...")
    encoded = scval(key)
    return {
        "label": label, "required": required,
        "key_json": {"contract_data": {"contract": contract, "key": key, "durability": "persistent"}},
        "key_xdr": b64(u32(6) + address(contract) + encoded + u32(1)),
        "cli": ["--id", contract] + ([] if key == "ledger_key_contract_instance" else ["--key-xdr", b64(encoded)]),
        "executable": executable,
    }


def enum_key(name, value):
    return {"vec": [{"symbol": name}, value]}


def inventory(manifest, phase):
    contracts = manifest["contracts"]
    feed = "xlm_usd_price_feed" if manifest["price_feed"]["kind"] == "production_sep40" else "xlm_usd_test_oracle"
    require(set(contracts) == ROLES | {feed}, "unexpected release contract inventory")
    targets = []
    for role, item in sorted(contracts.items()):
        code = item["wasm_hash"]
        require(len(code) == 64 and bytes.fromhex(code).hex() == code, "invalid Wasm hash")
        targets.append(data_target(role, item["address"], executable={"wasm": code}))
        targets.append({"label": role + " code", "required": True,
                        "key_json": {"contract_code": {"hash": code}},
                        "key_xdr": b64(u32(7) + bytes.fromhex(code)),
                        "cli": ["--wasm-hash", code], "executable": None})
    sacs = [manifest["assets"]["star_usd"]["sac"], manifest["assets"]["native_xlm_sac"]]
    for label, sac in zip(["starUSD SAC", "native XLM SAC"], sacs):
        targets.append(data_target(label, sac, executable="stellar_asset"))
    if phase == "bootstrap":
        bootstrap = manifest["bootstrap"]
        require(bootstrap["trove_id"] == 1 and bootstrap["owner"] == manifest["accounts"]["admin"], "unexpected bootstrap owner/id")
        for role, name, value in [
            ("trove_manager", "Trove", {"u32": 1}), ("sorted_troves", "Node", {"u32": 1}),
            ("trove_nft", "Owner", {"u32": 1}), ("trove_nft", "Balance", {"address": bootstrap["owner"]}),
        ]:
            targets.append(data_target(role + " " + name, contracts[role]["address"], enum_key(name, value)))
        # Only existing contract balances have Soroban TTL; G-account balances
        # and trustlines live in classic ledger entries. No external actors here.
        for sac in sacs:
            for role, item in sorted(contracts.items()):
                custody = sac == sacs[1] and role == "active_pool"
                sp_yield = (sac == sacs[0] and role == "stability_pool"
                            and int(bootstrap.get("recorded_debt_base_units", "0")) > int(bootstrap.get("borrowed_base_units", "0"))
                            and int(manifest.get("risk_parameters", {}).get("stability_pool_yield_split", "0")) > 0)
                targets.append(data_target(sac + " balance " + role, sac,
                                           enum_key("Balance", {"address": item["address"]}), required=custody or sp_yield))
        for name in ["CollateralSum", "YieldSum"]:
            targets.append(data_target("initial SP " + name, contracts["stability_pool"]["address"],
                                       enum_key(name, {"u64": "0"}), required=False))
    return list({target["key_xdr"]: target for target in targets}.values())


class Rpc:
    def __init__(self, url):
        self.url = url

    def call(self, method, params=None):
        # The public RPC rejects urllib's default User-Agent; identify this client.
        request = urllib.request.Request(self.url, headers={"Content-Type": "application/json", "User-Agent": "LucentDeployment/1.0"},
                                         data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}).encode())
        with urllib.request.urlopen(request, timeout=30) as response:
            body = json.load(response)
        require("error" not in body, "RPC failed: " + str(body.get("error")))
        return body["result"]

    def maximum(self):
        data = self.call("getLedgerEntries", {"keys": [b64(u32(8) + u32(10))], "xdrFormat": "json"})
        require(len(data["entries"]) == 1, "missing StateArchivalSettings")
        maximum = data["entries"][0]["dataJson"]["config_setting"]["state_archival"]["max_entry_ttl"]
        require(type(maximum) is int and 1 < maximum <= 0xffffffff, "invalid network maximum TTL")
        return maximum, data["latestLedger"]

    def entries(self, targets):
        require(0 < len(targets) <= 100, "release TTL footprint exceeds bounded inventory")
        data = self.call("getLedgerEntries", {"keys": [t["key_xdr"] for t in targets], "xdrFormat": "json"})
        return {canonical(e["keyJson"]): e for e in data["entries"]}, data["latestLedger"]


def validate_entries(targets, entries, ledger, minimum=None):
    present = []
    for target in targets:
        entry = entries.get(canonical(target["key_json"]))
        if entry is None:
            require(not target["required"], "missing/archived TTL entry: " + target["label"])
            continue
        live_until = entry.get("liveUntilLedgerSeq")
        require(type(live_until) is int and live_until >= ledger, "expired TTL entry: " + target["label"])
        if target["executable"] is not None:
            actual = entry["dataJson"]["contract_data"]["val"]["contract_instance"]["executable"]
            require(actual == target["executable"], "executable mismatch: " + target["label"])
        if minimum is not None:
            require(live_until >= minimum, "TTL below recorded maximum target: " + target["label"])
        present.append(target)
    return present


def save_manifest(path, manifest):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, prefix=path.name + ".ttl.", delete=False) as stream:
        json.dump(manifest, stream, indent=2)
        stream.write("\n")
        temp = stream.name
    os.replace(temp, path)


def validate_plan(plan):
    require(plan["policy"] == "network-maximum-v1" and type(plan["max_entry_ttl"]) is int
            and 1 < plan["max_entry_ttl"] <= 0xffffffff and type(plan["start_ledger"]) is int
            and plan["target_live_until"] == plan["start_ledger"] + plan["max_entry_ttl"] - 1,
            "invalid maximum-TTL plan")
    require(len(plan["keys"]) == len(set(plan["keys"])), "duplicate TTL proof keys")


def environment(manifest, rpc_url, mode):
    url = urllib.parse.urlsplit(rpc_url)
    require(not url.username and not url.password, "RPC URL must not embed credentials")
    if mode == "rehearsal":
        require(url.scheme == "http" and url.hostname in ("127.0.0.1", "localhost") and url.port, "rehearsal TTL endpoint must be loopback")
        expected = LOCAL
    else:
        require(mode == "mainnet" and url.scheme == "https", "mainnet TTL endpoint must be HTTPS")
        expected = PUBLIC
    release = manifest["release"]
    require(manifest["schema_version"] == 14 and release["flow"] == "deployer-launch-v1" and
            release["mode"] == mode and release["network_passphrase"] == expected, "TTL release network mismatch")
    return expected


def extend(path, manifest, phase, rpc, submit):
    require(not manifest["steps"].get("public_launch_requested"), "initial TTL extension is pre-launch only")
    if phase == "bootstrap":
        require(manifest["steps"].get("branch_bootstrapped"), "bootstrap must finish before extending its state")
    targets = inventory(manifest, phase)
    maximum, ledger = rpc.maximum()
    entries, observed = rpc.entries(targets)
    require(observed >= ledger, "RPC ledger moved backwards")
    targets = validate_entries(targets, entries, observed)
    for target in targets:
        target["required"] = True  # Once observed, an optional entry must not disappear during extension.
    keys = sorted(t["key_xdr"] for t in targets)
    previous = manifest.get("ttl", {}).get(phase)
    if previous:
        validate_plan(previous)
    if previous and previous["max_entry_ttl"] == maximum and previous["keys"] == keys:
        plan = previous
    else:
        plan = {"policy": "network-maximum-v1", "max_entry_ttl": maximum, "start_ledger": observed,
                "target_live_until": observed + maximum - 1, "keys": keys, "verified": False}
        if previous:
            manifest.setdefault("ttl_history", []).append({"phase": phase, **previous})
        manifest.setdefault("ttl", {})[phase] = plan
        save_manifest(path, manifest)  # Durable intent before any paid transaction.
    require(plan["target_live_until"] >= observed, "TTL plan expired; use ongoing maintenance")
    submitted = 0
    for target in targets:
        if entries[canonical(target["key_json"])]["liveUntilLedgerSeq"] >= plan["target_live_until"]:
            continue
        submit(target, maximum - 1)  # Protocol counts the current ledger in max_entry_ttl.
        fresh, at = rpc.entries([target])
        require(at >= observed, "RPC ledger moved backwards after extension")
        validate_entries([target], fresh, at, plan["target_live_until"])
        submitted += 1
    current_maximum, _ = rpc.maximum()
    require(current_maximum == maximum, "network maximum changed during TTL extension; rerun the phase")
    fresh, at = rpc.entries(targets)
    validate_entries(targets, fresh, at, plan["target_live_until"])
    plan.update(verified=True, verified_at_ledger=at, entry_count=len(targets),
                minimum_live_until=min(e["liveUntilLedgerSeq"] for e in fresh.values()))
    save_manifest(path, manifest)
    print(f"==> {phase} TTL verified for {len(targets)} entries at network maximum {maximum}; {submitted} extensions submitted", flush=True)


def verify(manifest, rpc, require_bootstrap=False, allow_pending_bootstrap=False):
    phases = ["deploy"]
    bootstrap_proof = manifest.get("ttl", {}).get("bootstrap", {})
    if require_bootstrap or bootstrap_proof.get("verified") or (
            not allow_pending_bootstrap and (manifest["steps"].get("branch_bootstrapped") or bootstrap_proof)):
        phases.append("bootstrap")
    for phase in phases:
        plan = manifest.get("ttl", {}).get(phase)
        require(plan and plan.get("verified") and plan["policy"] == "network-maximum-v1", "missing verified " + phase + " TTL coverage")
        validate_plan(plan)
        all_targets = inventory(manifest, phase)
        allowed = {t["key_xdr"]: t for t in all_targets}
        require(set(plan["keys"]) <= set(allowed), "TTL proof includes an unexpected target")
        require({t["key_xdr"] for t in all_targets if t["required"]} <= set(plan["keys"]), "TTL proof omits required entries")
        # Public activity may legitimately burn the NFT or delete sorted/trove
        # entries before an interrupted launch is recorded. Keep static coverage.
        static_keys = {t["key_xdr"] for t in inventory(manifest, "deploy")}
        targets = [dict(allowed[k], required=True) for k in plan["keys"]
                   if not manifest["steps"].get("public_launch_requested") or k in static_keys]
        entries, at = rpc.entries(targets)
        validate_entries(targets, entries, at, plan["target_live_until"])
    print("==> verified recorded deployment TTL coverage", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["extend", "verify"])
    parser.add_argument("--phase", choices=["deploy", "bootstrap"], default="deploy")
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--require-bootstrap", action="store_true")
    parser.add_argument("--allow-pending-bootstrap", action="store_true")
    args = parser.parse_args()
    manifest = json.loads(args.manifest.read_text())
    url = os.environ["LUCENT_RPC_URL"]
    expected = environment(manifest, url, os.environ["LUCENT_DEPLOYMENT_MODE"])
    rpc = Rpc(url)
    require(rpc.call("getNetwork")["passphrase"] == expected, "RPC network mismatch")
    if args.action == "verify":
        verify(manifest, rpc, args.require_bootstrap, args.allow_pending_bootstrap)
        return
    source = os.environ["LUCENT_ADMIN_SOURCE"]
    public = subprocess.check_output(["stellar", "keys", "public-key", source], text=True).strip()
    require(public == manifest["accounts"]["admin"], "TTL payer does not match deployment admin")

    def submit(target, offset):
        print("==> extending TTL: " + target["label"], flush=True)
        subprocess.run(["stellar", "contract", "extend", "--quiet", "--no-cache", "--rpc-url", url,
                        "--network-passphrase", expected, "--source-account", source,
                        "--ledgers-to-extend", str(offset), "--ttl-ledger-only"] + target["cli"],
                       check=True, stdout=subprocess.PIPE, text=True)

    extend(args.manifest, manifest, args.phase, rpc, submit)


if __name__ == "__main__":
    main()
