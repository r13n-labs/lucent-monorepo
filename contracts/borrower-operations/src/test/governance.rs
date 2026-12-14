use super::*;
use protocol_shared::upgradeable::PendingUpgrade;
use soroban_sdk::{BytesN, Error as HostError, Val, Vec};

// Address, admin getter, unauthorized-admin error, upgrade-timelock error.
fn components(f: &Fixture) -> [(Address, &'static str, u32, u32); 13] {
    let controller = ActivePoolClient::new(&f.env, &f.active_pool).star_usd_controller();
    let coordinator = CollateralRegistryClient::new(&f.env, &f.registry).branch_factory();
    [
        (
            f.registry.clone(),
            "lucent_admin",
            collateral_registry::Error::NotLucentAdmin as u32,
            collateral_registry::Error::UpgradeTimelockNotElapsed as u32,
        ),
        (
            coordinator,
            "registry_admin",
            branch_registration_coordinator::Error::NotRegistryAdmin as u32,
            branch_registration_coordinator::Error::UpgradeTimelockNotElapsed as u32,
        ),
        (
            controller,
            "admin",
            star_usd_controller::Error::NotAdmin as u32,
            star_usd_controller::Error::UpgradeTimelockNotElapsed as u32,
        ),
        (
            f.branch_manager.clone(),
            "admin",
            branch_manager::Error::NotAdmin as u32,
            branch_manager::Error::UpgradeTimelockNotElapsed as u32,
        ),
        (
            f.borrower_operations.clone(),
            "admin",
            Error::NotAdmin as u32,
            Error::UpgradeTimelockNotElapsed as u32,
        ),
        (
            f.trove_manager.clone(),
            "admin",
            trove_manager::Error::NotAdmin as u32,
            trove_manager::Error::UpgradeTimelockNotElapsed as u32,
        ),
        (
            f.trove_nft.clone(),
            "admin",
            trove_nft::Error::NotAdmin as u32,
            trove_nft::Error::UpgradeTimelockNotElapsed as u32,
        ),
        (
            f.sorted_troves.clone(),
            "admin",
            sorted_troves::Error::NotAdmin as u32,
            sorted_troves::Error::UpgradeTimelockNotElapsed as u32,
        ),
        (
            f.active_pool.clone(),
            "admin",
            active_pool::Error::NotAdmin as u32,
            active_pool::Error::UpgradeTimelockNotElapsed as u32,
        ),
        (
            f.default_pool.clone(),
            "admin",
            default_pool::Error::NotAdmin as u32,
            default_pool::Error::UpgradeTimelockNotElapsed as u32,
        ),
        (
            f.stability_pool.clone(),
            "admin",
            stability_pool::Error::NotAdmin as u32,
            stability_pool::Error::UpgradeTimelockNotElapsed as u32,
        ),
        (
            f.collateral_surplus_pool.clone(),
            "admin",
            coll_surplus_pool::Error::NotAdmin as u32,
            coll_surplus_pool::Error::UpgradeTimelockNotElapsed as u32,
        ),
        (
            f.price_feed.clone(),
            "admin",
            xlm_usd_price_feed::Error::NotAdmin as u32,
            xlm_usd_price_feed::Error::UpgradeTimelockNotElapsed as u32,
        ),
    ]
}

fn account(env: &Env) -> Address {
    // Exact MockAuth trees model contract wallets. Real invoker authorization
    // is tested separately without any authorization mocking.
    env.register(BorrowerProxy, ())
}

fn signed_call(env: &Env, signer: &Address, target: &Address, name: &str, args: Vec<Val>) {
    env.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: target,
            fn_name: name,
            args: args.clone(),
            sub_invokes: &[],
        },
    }]);
    env.invoke_contract::<Val>(target, &Symbol::new(env, name), args.clone());
    assert_eq!(
        env.auths(),
        [(
            signer.clone(),
            soroban_sdk::testutils::AuthorizedInvocation {
                function: soroban_sdk::testutils::AuthorizedFunction::Contract((
                    target.clone(),
                    Symbol::new(env, name),
                    args
                )),
                sub_invocations: [].into(),
            }
        )]
    );
    env.set_auths(&[]);
}

fn rejects(env: &Env, target: &Address, name: &str, args: Vec<Val>, code: u32) {
    assert!(
        matches!(env.try_invoke_contract::<Val, HostError>(target, &Symbol::new(env, name), args),
        Err(Ok(error)) if error == HostError::from_contract_error(code))
    );
}

#[test]
fn one_wallet_handover_rotates_all_thirteen_governed_contracts() {
    let f = setup_with_price_feed_and_snapshots(true, true, true, false);
    let env = &f.env;
    let next = account(env);
    let contracts = components(&f);
    let hash = BytesN::from_array(env, &[42; 32]);
    env.set_auths(&[]);
    for (target, _, _, _) in &contracts {
        signed_call(
            env,
            &f.admin,
            target,
            "propose_upgrade",
            (&f.admin, &hash).into_val(env),
        );
    }
    for (target, _, _, _) in contracts.iter().skip(3) {
        assert_eq!(
            env.invoke_contract::<Address>(target, &Symbol::new(env, "admin_registry"), vec![env]),
            f.registry
        );
    }
    let registry = CollateralRegistryClient::new(env, &f.registry);
    assert!(registry.try_propose_lucent_admin(&f.admin, &next).is_err());
    signed_call(
        env,
        &f.admin,
        &f.registry,
        "propose_lucent_admin",
        (&f.admin, &next).into_val(env),
    );
    for (target, getter, denied, _) in &contracts {
        assert_eq!(
            env.invoke_contract::<Address>(target, &Symbol::new(env, getter), vec![env]),
            f.admin
        );
        rejects(
            env,
            target,
            "cancel_upgrade",
            (&next,).into_val(env),
            *denied,
        );
    }
    assert!(registry.try_accept_lucent_admin(&next).is_err());
    signed_call(
        env,
        &next,
        &f.registry,
        "accept_lucent_admin",
        (&next,).into_val(env),
    );

    for (target, getter, denied, timelock) in &contracts {
        assert_eq!(
            env.invoke_contract::<Address>(target, &Symbol::new(env, getter), vec![env]),
            next
        );
        for operation in ["propose_upgrade", "execute_upgrade"] {
            rejects(
                env,
                target,
                operation,
                (&f.admin, &hash).into_val(env),
                *denied,
            );
        }
        rejects(
            env,
            target,
            "cancel_upgrade",
            (&f.admin,).into_val(env),
            *denied,
        );
        assert!(env
            .try_invoke_contract::<Val, HostError>(
                target,
                &Symbol::new(env, "cancel_upgrade"),
                (&next,).into_val(env)
            )
            .is_err());
        // Proposals survive a handover, with the original timelock. The new
        // admin can cancel them; an admin transfer never bypasses the delay.
        env.mock_auths(&[MockAuth {
            address: &next,
            invoke: &MockAuthInvoke {
                contract: target,
                fn_name: "execute_upgrade",
                args: (&next, &hash).into_val(env),
                sub_invokes: &[],
            },
        }]);
        rejects(
            env,
            target,
            "execute_upgrade",
            (&next, &hash).into_val(env),
            *timelock,
        );
        env.set_auths(&[]);
        signed_call(env, &next, target, "cancel_upgrade", (&next,).into_val(env));
        let pending: Option<PendingUpgrade> =
            env.invoke_contract(target, &Symbol::new(env, "pending_upgrade"), vec![env]);
        assert_eq!(pending, None);
        signed_call(
            env,
            &next,
            target,
            "propose_upgrade",
            (&next, &hash).into_val(env),
        );
    }
    assert_eq!(
        BranchManagerClient::new(env, &f.branch_manager).pause_guardian(),
        next
    );
    assert_eq!(registry.pause_guardian(), next);
}

#[test]
fn contract_admin_handover_preserves_real_auth_and_registry_pause_callbacks() {
    let f = setup_with_price_feed_and_snapshots(true, true, true, false);
    let env = &f.env;
    let next = env.register(BorrowerProxy, ());
    let third = env.register(BorrowerProxy, ());
    let contracts = components(&f);
    env.set_auths(&[]);
    BorrowerProxyClient::new(env, &f.admin).propose_registry_admin(&f.registry, &next);
    BorrowerProxyClient::new(env, &next).accept_registry_admin(&f.registry);
    let proxy = BorrowerProxyClient::new(env, &next);
    let hash = BytesN::from_array(env, &[43; 32]);
    for (target, getter, _, _) in &contracts {
        assert_eq!(
            env.invoke_contract::<Address>(target, &Symbol::new(env, getter), vec![env]),
            next
        );
        proxy.invoke_governance(
            target,
            &Symbol::new(env, "propose_upgrade"),
            &(&next, &hash).into_val(env),
        );
    }
    let branch = BranchManagerClient::new(env, &f.branch_manager);
    assert!(branch.try_pause_minting_debt(&f.admin).is_err());
    proxy.pause_registry_branch(&f.registry, &f.collateral);
    assert!(!branch.minting_debt_allowed());
    proxy.unpause_registry_branch(&f.registry, &f.collateral);
    assert!(branch.minting_debt_allowed());
    proxy.invoke_governance(
        &f.branch_manager,
        &Symbol::new(env, "pause_minting_debt"),
        &(&next,).into_val(env),
    );
    proxy.unpause_minting_debt(&f.branch_manager);

    let mut risk = branch.risk_parameters();
    risk.debt_cap += UNIT;
    assert_eq!(
        branch.try_propose_risk_parameters(&f.admin, &risk),
        Err(Ok(branch_manager::Error::NotAdmin))
    );
    proxy.invoke_governance(
        &f.branch_manager,
        &Symbol::new(env, "propose_risk_parameters"),
        &(&next, &risk).into_val(env),
    );
    assert_eq!(
        branch.try_execute_risk_parameters(),
        Err(Ok(branch_manager::Error::RiskTimelockNotElapsed))
    );
    assert_eq!(
        branch.pending_risk_parameters().unwrap().executable_at - env.ledger().timestamp(),
        7 * 24 * 60 * 60
    );
    proxy.propose_registry_admin(&f.registry, &third);
    BorrowerProxyClient::new(env, &third).accept_registry_admin(&f.registry);
    assert_eq!(
        branch.try_cancel_risk_parameters(&next),
        Err(Ok(branch_manager::Error::NotAdmin))
    );
    BorrowerProxyClient::new(env, &third).invoke_governance(
        &f.branch_manager,
        &Symbol::new(env, "cancel_risk_parameters"),
        &(&third,).into_val(env),
    );
    assert_eq!(branch.pending_risk_parameters(), None);
    assert_eq!(branch.pause_guardian(), third);
    for (target, getter, denied, _) in &contracts {
        assert_eq!(
            env.invoke_contract::<Address>(target, &Symbol::new(env, getter), vec![env]),
            third
        );
        rejects(
            env,
            target,
            "cancel_upgrade",
            (&next,).into_val(env),
            *denied,
        );
    }
    assert!(env.auths().is_empty());
}

#[test]
fn explicitly_delegated_guardian_survives_handover_without_unpause_authority() {
    let f = setup_with_price_feed_and_snapshots(true, true, false, false);
    let env = &f.env;
    let next = env.register(BorrowerProxy, ());
    let guardian = env.register(BorrowerProxy, ());
    env.set_auths(&[]);
    let old = BorrowerProxyClient::new(env, &f.admin);
    old.invoke_governance(
        &f.branch_manager,
        &Symbol::new(env, "set_pause_guardian"),
        &(&f.admin, &guardian).into_val(env),
    );
    old.propose_registry_admin(&f.registry, &next);
    BorrowerProxyClient::new(env, &next).accept_registry_admin(&f.registry);
    let branch = BranchManagerClient::new(env, &f.branch_manager);
    assert_eq!(branch.pause_guardian(), guardian);
    BorrowerProxyClient::new(env, &guardian).invoke_governance(
        &f.branch_manager,
        &Symbol::new(env, "pause_minting_debt"),
        &(&guardian,).into_val(env),
    );
    assert!(!branch.minting_debt_allowed());
    assert_eq!(
        branch.try_unpause_minting_debt(&guardian),
        Err(Ok(branch_manager::Error::NotAdmin))
    );
    BorrowerProxyClient::new(env, &next).unpause_minting_debt(&f.branch_manager);
    BorrowerProxyClient::new(env, &next).invoke_governance(
        &f.branch_manager,
        &Symbol::new(env, "set_pause_guardian"),
        &(&next, &next).into_val(env),
    );
    BorrowerProxyClient::new(env, &next).propose_registry_admin(&f.registry, &f.admin);
    old.accept_registry_admin(&f.registry);
    assert_eq!(branch.pause_guardian(), f.admin);
    assert!(env.auths().is_empty());
}

#[test]
fn broken_registry_never_restores_the_deployment_wallet() {
    let f = setup_with_price_feed_and_snapshots(true, true, true, false);
    let env = &f.env;
    let contracts = components(&f);
    env.set_auths(&[]);
    // Simulate a registry upgrade removing its admin query. No component may
    // silently fall back to the original deployment wallet.
    env.register_at(&f.registry, EmptyContract, ());
    for (target, getter, _, _) in contracts.iter().skip(1) {
        assert!(env
            .try_invoke_contract::<Address, HostError>(target, &Symbol::new(env, getter), vec![env])
            .is_err());
        assert!(env
            .try_invoke_contract::<Val, HostError>(
                target,
                &Symbol::new(env, "cancel_upgrade"),
                (&f.admin,).into_val(env)
            )
            .is_err());
    }
}

#[test]
fn equal_initial_admins_do_not_allow_binding_a_different_registry() {
    let f = setup_with_price_feed_and_snapshots(true, true, true, false);
    let env = &f.env;
    env.mock_all_auths();
    let other_registry = protocol_shared::testutils::admin_registry(env, &f.admin);
    let branch = env.register(
        BranchManager,
        (&other_registry, &f.collateral, &risk_parameters(), &true),
    );
    let source = xlm_usd_price_feed::XlmUsdPriceFeedClient::new(env, &f.price_feed);
    let feed = env.register(
        xlm_usd_price_feed::XlmUsdPriceFeed,
        (
            &other_registry,
            &f.collateral,
            &xlm_usd_price_feed::PriceFeedConfig {
                primary: source.primary(),
                source_policy: source.source_policy(),
            },
        ),
    );
    env.set_auths(&[]);
    let roles = BranchManagerClient::new(env, &f.branch_manager).roles();
    let cases: [(&Address, &str, Vec<Val>, u32); 2] = [
        (
            &branch,
            "bind_roles",
            (&f.admin, &roles).into_val(env),
            branch_manager::Error::InvalidAdminRegistry as u32,
        ),
        (
            &feed,
            "bind_branch",
            (&f.admin, &f.branch_manager).into_val(env),
            xlm_usd_price_feed::Error::InvalidBranchManager as u32,
        ),
    ];
    for (target, name, args, code) in cases {
        env.mock_auths(&[MockAuth {
            address: &f.admin,
            invoke: &MockAuthInvoke {
                contract: target,
                fn_name: name,
                args: args.clone(),
                sub_invokes: &[],
            },
        }]);
        rejects(env, target, name, args, code);
        env.set_auths(&[]);
    }
}

#[test]
#[should_panic(expected = "Error(Contract, #1000)")]
fn component_constructor_rejects_a_registry_without_the_admin_interface() {
    let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let unrelated = env.register(EmptyContract, ());
    env.register(SortedTroves, (&unrelated,));
}

#[test]
#[should_panic(expected = "Error(Contract, #1000)")]
fn component_constructor_rejects_a_wallet_in_place_of_the_registry() {
    let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let wallet = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .issuer()
        .address();
    env.register(SortedTroves, (&wallet,));
}
