use std::{env, fs, path::PathBuf};

use collateral_registry::{Branch, CollateralRegistryClient, STORAGE_VERSION};
use protocol_shared::stablecoin::StarUsdBranchOperators;
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger},
    token::StellarAssetClient,
    Address, Env,
};

const V1_WASM_ENV: &str = "LUCENT_COLLATERAL_REGISTRY_V1_WASM";
const V2_WASM_ENV: &str = "LUCENT_COLLATERAL_REGISTRY_V2_WASM";

#[contract]
struct MockTroveManager;

#[contractimpl]
impl MockTroveManager {
    pub fn set_ownership_components(env: Env, borrower_operations: Address, trove_nft: Address) {
        env.storage()
            .instance()
            .set(&symbol_short!("bo"), &borrower_operations);
        env.storage()
            .instance()
            .set(&symbol_short!("nft"), &trove_nft);
    }

    pub fn matches_ownership_components(
        env: Env,
        borrower_operations: Address,
        trove_nft: Address,
    ) -> bool {
        env.storage()
            .instance()
            .get::<_, Address>(&symbol_short!("bo"))
            == Some(borrower_operations)
            && env
                .storage()
                .instance()
                .get::<_, Address>(&symbol_short!("nft"))
                == Some(trove_nft)
    }
}

#[contract]
struct MockTroveNft;

#[contractimpl]
impl MockTroveNft {
    pub fn __constructor(env: Env, trove_manager: Address, borrower_operations: Address) {
        env.storage()
            .instance()
            .set(&symbol_short!("tm"), &trove_manager);
        env.storage()
            .instance()
            .set(&symbol_short!("bo"), &borrower_operations);
    }

    pub fn matches_components(
        env: Env,
        trove_manager: Address,
        borrower_operations: Address,
    ) -> bool {
        env.storage()
            .instance()
            .get::<_, Address>(&symbol_short!("tm"))
            == Some(trove_manager)
            && env
                .storage()
                .instance()
                .get::<_, Address>(&symbol_short!("bo"))
                == Some(borrower_operations)
    }
}

#[contract]
struct MockStarUsdController;

#[contractimpl]
impl MockStarUsdController {
    pub fn register_branch_operators(_registry: Address, _operators: StarUsdBranchOperators) {}
}

fn load_wasm(variable: &str) -> Vec<u8> {
    let path = env::var_os(variable)
        .map(PathBuf::from)
        .unwrap_or_else(|| panic!("{variable} must point to a built Wasm file"));
    fs::read(&path).unwrap_or_else(|error| panic!("failed to read {}: {error}", path.display()))
}

fn stellar_asset(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .address()
}

fn ledger_account(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .issuer()
        .address()
}

fn wasm_component(env: &Env, wasm: &[u8], star_usd: &Address, admin: &Address) -> Address {
    env.register(
        wasm,
        (star_usd, admin, &soroban_sdk::Vec::<Address>::new(env)),
    )
}

/// Built artifacts are supplied by scripts/test-collateral-registry-upgrade.sh.
#[test]
#[ignore = "run through scripts/test-collateral-registry-upgrade.sh"]
fn real_wasm_upgrade_preserves_address_and_registry_state() {
    let v1_wasm = load_wasm(V1_WASM_ENV);
    let v2_wasm = load_wasm(V2_WASM_ENV);
    assert_ne!(v1_wasm, v2_wasm, "v1 and v2 Wasm must differ");

    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    // Wasm constructors are nested under the host create-contract operation,
    // so fixture deployment needs non-root auth recording. Authorization
    // behavior itself is covered by the focused contract tests.
    env.mock_all_auths_allowing_non_root_auth();
    env.ledger().set_timestamp(1_000);

    let star_usd = stellar_asset(&env);
    let admin = ledger_account(&env);
    let controller = env.register(MockStarUsdController, ());
    StellarAssetClient::new(&env, &star_usd).set_admin(&controller);
    let registry_id = env.register(
        v1_wasm.as_slice(),
        (&star_usd, &admin, &soroban_sdk::Vec::<Address>::new(&env)),
    );
    let original_registry_id = registry_id.clone();
    let registry = CollateralRegistryClient::new(&env, &registry_id);

    // Every address is a deployed contract. The ownership pair additionally
    // exposes the mutual relationship checks required by branch validation.
    let branch_factory = wasm_component(&env, &v1_wasm, &star_usd, &admin);
    let borrower_operations = wasm_component(&env, &v1_wasm, &star_usd, &admin);
    let trove_manager = env.register(MockTroveManager, ());
    let trove_nft = env.register(
        MockTroveNft,
        (trove_manager.clone(), borrower_operations.clone()),
    );
    MockTroveManagerClient::new(&env, &trove_manager)
        .set_ownership_components(&borrower_operations, &trove_nft);
    let branch = Branch {
        token: stellar_asset(&env),
        trove_manager,
        trove_nft,
        stability_pool: wasm_component(&env, &v1_wasm, &star_usd, &admin),
        borrower_operations,
        active_pool: wasm_component(&env, &v1_wasm, &star_usd, &admin),
        branch_manager: wasm_component(&env, &v1_wasm, &star_usd, &admin),
    };

    registry.set_branch_factory(&admin, &branch_factory);
    registry.propose_new_branch(&branch_factory, &branch);
    let executable_at = registry.pending_branch(&branch.token).executable_at;
    env.ledger().set_timestamp(executable_at);
    registry.execute_new_branch(&branch_factory, &branch.token);

    assert_eq!(registry.version(), 1);
    assert_eq!(registry.storage_version(), STORAGE_VERSION);
    assert_eq!(registry.pause_guardian(), admin);
    assert_eq!(registry.total_collaterals(), 1);
    assert_eq!(registry.get_branch(&branch.token), branch);

    let v1_hash = env.deployer().upload_contract_wasm(v1_wasm.as_slice());
    let v2_hash = env.deployer().upload_contract_wasm(v2_wasm.as_slice());
    assert_ne!(v1_hash, v2_hash);

    registry.propose_upgrade(&admin, &v2_hash);
    let proposed_at = registry.pending_upgrade().unwrap().proposed_at;
    env.ledger()
        .set_timestamp(proposed_at + registry.upgrade_timelock());
    registry.execute_upgrade(&admin, &v2_hash);

    // The rehearsal changes code to version 2 while preserving version-1 storage.
    let upgraded = CollateralRegistryClient::new(&env, &original_registry_id);
    assert_eq!(upgraded.address, original_registry_id);
    assert_eq!(upgraded.version(), 2);
    assert_eq!(upgraded.storage_version(), STORAGE_VERSION);
    assert_eq!(upgraded.pause_guardian(), admin);
    assert_eq!(upgraded.lucent_admin(), admin);
    assert_eq!(upgraded.star_usd(), star_usd);
    assert_eq!(upgraded.branch_factory(), branch_factory);
    assert_eq!(upgraded.total_collaterals(), 1);
    assert_eq!(upgraded.get_token(&0), branch.token);
    assert_eq!(upgraded.get_branch(&branch.token), branch);
    assert!(upgraded.is_branch_active(&branch.token));
    assert_eq!(upgraded.pending_upgrade(), None);
}
