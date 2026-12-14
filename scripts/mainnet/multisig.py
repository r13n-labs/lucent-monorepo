#!/usr/bin/env python3
"""Prepare exact transaction files for external Stellar multisig signing."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from ttl import Rpc, address, b64, environment, require

NEEDS_SIGNATURES = 75
REQUEST_LIFETIME = 3600


def ledger_account(entry, target):
    require(entry["account_id"] == target, "treasury account entry mismatch")
    weights = bytes.fromhex(entry["thresholds"])
    require(len(weights) == 4, "invalid account thresholds")
    signers = [{"key": target, "weight": weights[0]}] + entry["signers"]
    return {"sequence": entry["seq_num"],
            "thresholds": dict(zip(("low_threshold", "med_threshold", "high_threshold"), weights[1:])),
            "signers": [dict(s, type="ed25519_public_key" if s["key"].startswith("G") else "unsupported")
                        for s in signers]}


def signing_policy(account):
    """No individual signer may govern or weaken the signing policy alone."""
    thresholds = account["thresholds"]
    low, medium, high = (thresholds[k] for k in ("low_threshold", "med_threshold", "high_threshold"))
    require(all(type(v) is int for v in (low, medium, high)), "invalid thresholds")
    require(0 <= low <= medium <= high <= 255 and medium > 0, "unsafe multisig thresholds")
    signers = sorted(
        ({"key": s["key"], "weight": s["weight"], "type": s["type"]}
         for s in account["signers"] if s["weight"] > 0), key=lambda s: s["key"])
    require(len(signers) >= 2, "treasury must require multiple signers")
    require(len({s["key"] for s in signers}) == len(signers), "duplicate signer")
    for signer in signers:
        require(signer["type"] == "ed25519_public_key", "only Ed25519 account multisigs are supported")
        require(type(signer["weight"]) is int and 0 < signer["weight"] < medium,
                "a single signer can authorize governance")
        require(signer["key"].startswith("G"), "invalid signer key")
        address(signer["key"])
    require(sum(s["weight"] for s in signers) >= high, "unreachable multisig threshold")
    return {"thresholds": thresholds, "signers": signers}


def save(path, value):
    temp = path.with_name(path.name + ".multisig.tmp")
    temp.write_text(json.dumps(value, indent=2) + "\n")
    os.replace(temp, path)


def cli(*args, input=None):
    return subprocess.run(["stellar", *args], input=input, text=True, check=True,
                          stdout=subprocess.PIPE).stdout.strip()


def decode(envelope):
    return json.loads(cli("tx", "decode", input=envelope))


def encode(value):
    return cli("tx", "encode", input=json.dumps(value))


def transaction(value):
    require(set(value) == {"tx"}, "expected an ordinary v1 envelope, not a fee bump")
    return value["tx"]["tx"]


def check_signed(prepared, signed):
    require(transaction(prepared) == transaction(signed), "signed transaction differs from the prepared request")
    signatures = signed["tx"]["signatures"]
    require(len(signatures) >= 2, "collect at least two multisig signatures")
    require(len({json.dumps(s, sort_keys=True) for s in signatures}) == len(signatures),
            "duplicate signatures do not meet a multisig threshold")


def request_is_current(request, tx, sequence, now):
    require(now < request["expires_at"], "signing request expired; refresh it and collect new signatures")
    require(int(tx["seq_num"]) == int(sequence) + 1, "treasury sequence changed; refresh the signing request")


def unresolved_launch(manifest):
    return bool(manifest["steps"].get("public_launch_requested") and not manifest["steps"].get("public_launch"))


def require_refresh_safe(request, tx, sequence, now, status, launch_unresolved):
    require(status in ("NOT_FOUND", "FAILED"), "transaction succeeded or is unresolved; recover the phase first")
    require(now > request["expires_at"] or int(sequence) >= int(tx["seq_num"]),
            "wait until the old request expires before refreshing")
    require(not launch_unresolved, "resolve the previous launch before refreshing")


def describe(manifest, step):
    target = manifest["accounts"]["treasury"]
    if step == "treasury_trustline":
        return {"source": target, "asset": manifest["assets"]["star_usd"]["classic_asset"],
                "operation": "change_trust", "limit": "9223372036854775807"}
    if step == "branch_guardian":
        guardian = manifest["release"]["pause_guardians"]["branch"] or target
        require(guardian.startswith("G"), "branch guardian must be a public G-account")
        address(guardian)
        return {"source": target, "contract": manifest["contracts"]["branch_manager"]["address"],
                "method": "set_pause_guardian", "argument": "admin-address", "value": target,
                "new_guardian": guardian}
    key, method, argument = {
        "admin_accept": ("collateral_registry", "accept_lucent_admin", "pending-admin"),
    }[step]
    return {"source": target, "contract": manifest["contracts"][key]["address"],
            "method": method, "argument": argument, "value": target}


def build_request(intent, network):
    common = ["--quiet", "--no-cache", *network, "--source-account", intent["source"],
              "--build-only", "--inclusion-fee", "10000"]
    if intent.get("operation") == "change_trust":
        raw = cli("tx", "new", "change-trust", *common, "--line", intent["asset"], "--limit", intent["limit"])
    else:
        extra = ["--new-guardian", intent["new_guardian"]] if "new_guardian" in intent else []
        raw = cli("contract", "invoke", *common, "--id", intent["contract"], "--",
                  intent["method"], "--" + intent["argument"], intent["value"], *extra)
    value = decode(raw)
    tx = transaction(value)
    require(tx["source_account"] == intent["source"] and len(tx["operations"]) == 1,
            "unexpected transaction source or operation count")
    expires = int(time.time()) + REQUEST_LIFETIME
    tx["cond"] = {"time": {"min_time": "0", "max_time": str(expires)}}
    raw = encode(value)
    if "contract" in intent:
        # CLI --build-only returns an unassembled tx. Simulation adds resource
        # limits and source-account credentials; no private key is involved.
        raw = cli("tx", "simulate", "--quiet", "--no-cache", *network,
                  "--source-account", intent["source"], input=raw)
        value = decode(raw)
        tx = transaction(value)
        auth = tx["operations"][0]["body"]["invoke_host_function"]["auth"]
        require(all(a["credentials"] == "source_account" for a in auth),
                "unexpected separate Soroban authorization; wallet-specific integration required")
    require(not decode(raw)["tx"]["signatures"], "prepared request must be unsigned")
    return raw, expires


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["pin-policy", "policy", "transact"])
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--step", choices=["treasury_trustline", "admin_accept", "branch_guardian"])
    args = parser.parse_args()
    manifest = json.loads(args.manifest.read_text())
    url = os.environ["LUCENT_RPC_URL"]
    passphrase = environment(manifest, url, os.environ["LUCENT_DEPLOYMENT_MODE"])
    rpc = Rpc(url)
    require(rpc.call("getNetwork")["passphrase"] == passphrase, "RPC network mismatch")
    target = manifest["accounts"]["treasury"]
    require(target.startswith("G"), "this signing flow supports Stellar G-account multisigs; C-wallet integration is pending")
    address(target)
    # For a G address, SCAddress and LedgerKey::Account have the same XDR
    # discriminants (0, 0, Ed25519 bytes). Read policy and sequence directly
    # from RPC ledger state, avoiding Horizon ingestion lag during handover.
    entries = rpc.call("getLedgerEntries", {"keys": [b64(address(target))], "xdrFormat": "json"})["entries"]
    require(len(entries) == 1, "treasury account is not funded")
    account = ledger_account(entries[0]["dataJson"]["account"], target)
    policy = signing_policy(account)
    governance = manifest.get("governance")
    if governance is None:
        require(args.action == "pin-policy", "missing governance plan")
        governance = {"target": target, "current_admin": manifest["accounts"]["admin"], "signing_policy": policy}
        manifest["governance"] = governance
        save(args.manifest, manifest)
    require(governance["target"] == target and governance["signing_policy"] == policy,
            "multisig address/signing policy changed from the deployment plan")
    if args.action in ("pin-policy", "policy"):
        print("==> verified treasury multisig signing policy")
        return
    require(args.step is not None, "missing signing step")
    step = args.step
    intent = describe(manifest, step)
    network = ["--rpc-url", url, "--network-passphrase", passphrase]
    directory = Path(str(args.manifest) + ".signing")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    request = manifest.get("signing", {}).get(step)
    refresh = os.environ.get("LUCENT_REFRESH_SIGNING_REQUEST") == "yes"
    signed_path = os.environ.get("LUCENT_SIGNED_TRANSACTION_FILE")
    if request:
        require(request["intent"] == intent and request["network_passphrase"] == passphrase,
                "signing request differs from the release plan")
        if refresh:
            require(not signed_path, "refresh without a signed envelope, then collect new signatures")
            result = rpc.call("getTransaction", {"hash": request["hash"]})
            require_refresh_safe(request, transaction(decode(request["unsigned_xdr"])),
                                 account["sequence"], int(time.time()), result["status"],
                                 unresolved_launch(manifest))
            manifest.setdefault("signing_history", {}).setdefault(step, []).append(request)
            request = None
    if request is None:
        require(not signed_path, "prepare a request before supplying signatures")
        raw, expires = build_request(intent, network)
        tx_hash = cli("tx", "hash", *network, input=raw)
        unsigned = directory / (step + ".unsigned.xdr")
        unsigned.write_text(raw + "\n")
        request = {"intent": intent, "network_passphrase": passphrase, "hash": tx_hash,
                   "expires_at": expires, "unsigned_xdr": raw, "status": "prepared"}
        manifest.setdefault("signing", {})[step] = request
        save(args.manifest, manifest)
        save(directory / (step + ".json"), request)
    prepared = decode(request["unsigned_xdr"])
    require(cli("tx", "hash", *network, input=request["unsigned_xdr"]) == request["hash"], "prepared transaction hash mismatch")
    request_is_current(request, transaction(prepared), account["sequence"], int(time.time()))
    if not signed_path:
        # Reconstruct review files from the pinned manifest after a lost-file
        # recovery; never regenerate the transaction while signatures circulate.
        (directory / (step + ".unsigned.xdr")).write_text(request["unsigned_xdr"] + "\n")
        save(directory / (step + ".json"), request)
        print(f"Sign {directory / (step + '.unsigned.xdr')} with the multisig. Hash: {request['hash']}", file=sys.stderr)
        print("Rerun this phase with LUCENT_SIGNED_TRANSACTION_FILE=/absolute/path/to/signed.xdr", file=sys.stderr)
        sys.exit(NEEDS_SIGNATURES)
    signed = Path(signed_path).read_text().strip()
    check_signed(prepared, decode(signed))
    require(cli("tx", "hash", *network, input=signed) == request["hash"], "signed transaction hash mismatch")
    request["status"] = "submitting"
    save(args.manifest, manifest)
    # Network signature verification remains authoritative. Never alter or
    # re-simulate an envelope after external signatures have been collected.
    os.environ["LUCENT_MULTISIG_STEP"] = step
    cli("tx", "send", "--no-cache", *network, input=signed)
    request["status"] = "submitted"
    save(args.manifest, manifest)
    print("==> submitted multisig transaction: " + step)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit("multisig: " + str(error))
