use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contractclient, contracttype, symbol_short, vec, Address, Env, IntoVal,
};

pub const STAR_USD_DECIMALS: u32 = 7;
pub const STAR_USD_SCALE: i128 = 10_000_000;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StarUsdBranchOperators {
    pub borrower_operations: Address,
    pub active_pool: Address,
    pub trove_manager: Address,
    pub stability_pool: Address,
    pub branch_manager: Address,
}

/// Authorize a SAC burn from the contract currently executing.
///
/// The controller invokes the SAC one level below the holder contract, so
/// Soroban's direct contract-invoker authorization is not enough by itself.
/// This explicit, amount-bound subtree lets protocol contracts safely burn
/// starUSD that they have already taken into custody.
pub fn authorize_sac_burn_from_current_contract(env: &Env, sac: &Address, amount: i128) {
    let holder = env.current_contract_address();
    env.authorize_as_current_contract(vec![
        env,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: sac.clone(),
                fn_name: symbol_short!("burn"),
                args: vec![env, holder.into_val(env), amount.into_val(env)],
            },
            sub_invocations: vec![env],
        }),
    ]);
}

#[contractclient(name = "StarUsdControllerClient")]
pub trait StarUsdControllerInterface {
    fn sac(env: Env) -> Address;
    fn collateral_registry(env: Env) -> Address;
    fn mint(env: Env, operator: Address, to: Address, amount: i128);
    fn burn(env: Env, operator: Address, from: Address, amount: i128);
    fn register_branch_operators(env: Env, registry: Address, operators: StarUsdBranchOperators);
    fn is_authorized_minter(env: Env, operator: Address) -> bool;
    fn is_authorized_burner(env: Env, operator: Address) -> bool;
}
