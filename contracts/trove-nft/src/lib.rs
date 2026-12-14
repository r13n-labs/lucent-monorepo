#![no_std]

//! Transferable ownership certificate for one Lucent collateral branch.
//!
//! Each live trove has exactly one NFT with the same `u32` ID. TroveManager
//! alone can mint and burn certificates. Standard transfers notify the bound
//! BorrowerOperations contract so owner-specific delegates cannot survive an
//! ownership change.

use protocol_shared::{
    branch::BranchManagerClient,
    nft::{TroveNftRendererClient, TroveTransferReceiverClient},
    troves::TroveManagerClient,
    upgradeable::{self, PendingUpgrade, UpgradeError},
};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    BytesN, Env, Executable, String,
};
use stellar_tokens::non_fungible::{
    burnable::emit_burn, Base, ContractOverrides, NFTStorageKey, NonFungibleToken,
};

const CONTRACT_VERSION: u32 = 1;
const STORAGE_VERSION: u32 = 1;
const INSTANCE_TTL_THRESHOLD: u32 = 120_960;
const PERSISTENT_TTL_THRESHOLD: u32 = 2_592_000;

#[contract]
pub struct TroveNft;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Roles,
    StorageVersion,
    Renderer,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Roles {
    pub trove_manager: Address,
    pub borrower_operations: Address,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    InvalidAdmin = 2,
    NotAdmin = 3,
    RolesAlreadyBound = 4,
    RolesNotBound = 5,
    InvalidRole = 6,
    InvalidRoleConfiguration = 7,
    UnauthorizedOperator = 8,
    InvalidTokenId = 9,
    TokenAlreadyExists = 10,
    NoPendingUpgrade = 11,
    InvalidUpgradeWasmHash = 12,
    UpgradeTimelockNotElapsed = 13,
    UpgradeArithmeticOverflow = 14,
    InvalidAdminRegistry = 15,
    InvalidRenderer = 16,
}

#[contractevent(topics = ["trove_nft", "initialized"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Initialized {
    pub admin: Address,
}

#[contractevent(topics = ["trove_nft", "roles_bound"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RolesBound {
    pub roles: Roles,
}

#[contractevent(topics = ["trove_nft", "renderer_updated"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RendererUpdated {
    pub renderer: Address,
}

fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, env.storage().max_ttl());
}

fn extend_persistent<K>(env: &Env, key: &K)
where
    K: soroban_sdk::IntoVal<Env, soroban_sdk::Val>,
{
    if env.storage().persistent().has(key) {
        env.storage().persistent().extend_ttl(
            key,
            PERSISTENT_TTL_THRESHOLD.min(env.storage().max_ttl()),
            env.storage().max_ttl(),
        );
    }
}

fn extend_owner_and_balance(env: &Env, token_id: u32, owner: &Address) {
    extend_persistent(env, &NFTStorageKey::Owner(token_id));
    extend_persistent(env, &NFTStorageKey::Balance(owner.clone()));
}

fn admin(env: &Env) -> Result<Address, Error> {
    protocol_shared::governance::admin(env).map_err(|_| Error::InvalidAdminRegistry)
}

fn roles(env: &Env) -> Result<Roles, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Roles)
        .ok_or(Error::RolesNotBound)
}

fn require_admin(env: &Env, operator: &Address) -> Result<(), Error> {
    if admin(env)? != *operator {
        return Err(Error::NotAdmin);
    }
    operator.require_auth();
    Ok(())
}

fn require_trove_manager(env: &Env, operator: &Address) -> Result<(), Error> {
    if roles(env)?.trove_manager != *operator {
        return Err(Error::UnauthorizedOperator);
    }
    operator.require_auth();
    Ok(())
}

fn rendered_token_uri(env: &Env, token_id: u32, owner: &Address) -> Option<String> {
    let renderer = env
        .storage()
        .instance()
        .get::<_, Address>(&DataKey::Renderer)?;
    let trove_manager = roles(env).ok()?.trove_manager;
    // TroveManager reports a batched trove with its batch's rate.
    let trove = TroveManagerClient::new(env, &trove_manager)
        .try_latest_trove(&token_id)
        .ok()?
        .ok()?;
    TroveNftRendererClient::new(env, &renderer)
        .try_token_uri(&token_id, owner, &trove)
        .ok()?
        .ok()
}

/// The renderer's BranchManager must name this NFT, so a renderer built for
/// another branch cannot show that branch's price and risk limits here.
fn renderer_belongs_here(env: &Env, renderer: &Address) -> bool {
    if !valid_wasm(env, renderer) {
        return false;
    }
    let Some(branch_manager) = TroveNftRendererClient::new(env, renderer)
        .try_branch_manager()
        .ok()
        .and_then(Result::ok)
    else {
        return false;
    };
    matches!(
        BranchManagerClient::new(env, &branch_manager).try_trove_nft(),
        Ok(Ok(nft)) if nft == env.current_contract_address()
    )
}

fn valid_wasm(env: &Env, address: &Address) -> bool {
    matches!(address.executable(), Some(Executable::Wasm(_)))
        && *address != env.current_contract_address()
}

fn notify_transfer(env: &Env, token_id: u32, from: &Address, to: &Address) {
    let receiver = roles(env)
        .unwrap_or_else(|error| panic_with_error!(env, error))
        .borrower_operations;
    TroveTransferReceiverClient::new(env, &receiver).on_trove_transfer(
        &env.current_contract_address(),
        &token_id,
        from,
        to,
    );
}

/// Overrides the audited OpenZeppelin base only where Lucent needs stronger
/// TTL guarantees and an ownership-transfer callback.
pub struct TroveNftOverrides;

impl ContractOverrides for TroveNftOverrides {
    fn balance(env: &Env, owner: &Address) -> u32 {
        let value = Base::balance(env, owner);
        extend_persistent(env, &NFTStorageKey::Balance(owner.clone()));
        extend_instance(env);
        value
    }

    fn owner_of(env: &Env, token_id: u32) -> Address {
        let owner = Base::owner_of(env, token_id);
        extend_owner_and_balance(env, token_id, &owner);
        extend_instance(env);
        owner
    }

    fn transfer(env: &Env, from: &Address, to: &Address, token_id: u32) {
        Base::transfer(env, from, to, token_id);
        extend_owner_and_balance(env, token_id, to);
        extend_persistent(env, &NFTStorageKey::Balance(from.clone()));
        notify_transfer(env, token_id, from, to);
        extend_instance(env);
    }

    fn transfer_from(env: &Env, spender: &Address, from: &Address, to: &Address, token_id: u32) {
        Base::transfer_from(env, spender, from, to, token_id);
        extend_owner_and_balance(env, token_id, to);
        extend_persistent(env, &NFTStorageKey::Balance(from.clone()));
        notify_transfer(env, token_id, from, to);
        extend_instance(env);
    }

    fn approve(
        env: &Env,
        approver: &Address,
        approved: &Address,
        token_id: u32,
        live_until_ledger: u32,
    ) {
        Base::approve(env, approver, approved, token_id, live_until_ledger);
        extend_instance(env);
    }

    fn approve_for_all(env: &Env, owner: &Address, operator: &Address, live_until_ledger: u32) {
        Base::approve_for_all(env, owner, operator, live_until_ledger);
        extend_instance(env);
    }

    fn get_approved(env: &Env, token_id: u32) -> Option<Address> {
        let value = Base::get_approved(env, token_id);
        extend_instance(env);
        value
    }

    fn is_approved_for_all(env: &Env, owner: &Address, operator: &Address) -> bool {
        let value = Base::is_approved_for_all(env, owner, operator);
        extend_instance(env);
        value
    }

    fn name(env: &Env) -> String {
        let value = Base::name(env);
        extend_instance(env);
        value
    }

    fn symbol(env: &Env) -> String {
        let value = Base::symbol(env);
        extend_instance(env);
        value
    }

    /// With a renderer set, the metadata is built on-chain from the trove's
    /// latest state on every read. Without one, or if the trove read or the
    /// renderer fails, it is `base_uri + token_id`: presentation must never
    /// make an existing token unreadable.
    fn token_uri(env: &Env, token_id: u32) -> String {
        let owner = Base::owner_of(env, token_id);
        extend_owner_and_balance(env, token_id, &owner);
        extend_instance(env);
        rendered_token_uri(env, token_id, &owner).unwrap_or_else(|| Base::token_uri(env, token_id))
    }
}

#[contractimpl(contracttrait)]
impl NonFungibleToken for TroveNft {
    type ContractType = TroveNftOverrides;
}

#[contractimpl]
impl TroveNft {
    pub fn __constructor(
        env: Env,
        admin_registry: Address,
        base_uri: String,
        name: String,
        symbol: String,
    ) {
        let admin = protocol_shared::governance::initialize(&env, &admin_registry);
        if !matches!(
            admin.executable(),
            Some(Executable::Account) | Some(Executable::Wasm(_))
        ) {
            panic_with_error!(&env, Error::InvalidAdmin);
        }
        env.storage()
            .instance()
            .set(&DataKey::StorageVersion, &STORAGE_VERSION);
        Base::set_metadata(&env, base_uri, name, symbol);
        Initialized { admin }.publish(&env);
        extend_instance(&env);
    }

    pub fn bind_roles(env: Env, admin: Address, value: Roles) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        if env.storage().instance().has(&DataKey::Roles) {
            return Err(Error::RolesAlreadyBound);
        }
        if !valid_wasm(&env, &value.trove_manager)
            || !valid_wasm(&env, &value.borrower_operations)
            || value.trove_manager == value.borrower_operations
        {
            return Err(Error::InvalidRole);
        }
        if !matches!(
            TroveManagerClient::new(&env, &value.trove_manager).try_matches_ownership_components(
                &value.borrower_operations,
                &env.current_contract_address(),
            ),
            Ok(Ok(true))
        ) {
            return Err(Error::InvalidRoleConfiguration);
        }
        env.storage().instance().set(&DataKey::Roles, &value);
        RolesBound {
            roles: value.clone(),
        }
        .publish(&env);
        extend_instance(&env);
        Ok(())
    }

    pub fn mint(env: Env, operator: Address, to: Address, token_id: u32) -> Result<(), Error> {
        require_trove_manager(&env, &operator)?;
        if token_id == 0 {
            return Err(Error::InvalidTokenId);
        }
        if env
            .storage()
            .persistent()
            .has(&NFTStorageKey::Owner(token_id))
        {
            return Err(Error::TokenAlreadyExists);
        }
        Base::mint(&env, &to, token_id);
        extend_owner_and_balance(&env, token_id, &to);
        extend_instance(&env);
        Ok(())
    }

    pub fn burn(env: Env, operator: Address, token_id: u32) -> Result<(), Error> {
        require_trove_manager(&env, &operator)?;
        let owner = Base::owner_of(&env, token_id);
        Base::update(&env, Some(&owner), None, token_id);
        emit_burn(&env, &owner, token_id);
        extend_persistent(&env, &NFTStorageKey::Balance(owner));
        extend_instance(&env);
        Ok(())
    }

    pub fn extend_token_ttl(env: Env, token_id: u32) {
        let owner = Base::owner_of(&env, token_id);
        extend_owner_and_balance(&env, token_id, &owner);
        extend_instance(&env);
    }

    pub fn version() -> u32 {
        CONTRACT_VERSION
    }

    pub fn storage_version(env: Env) -> Result<u32, Error> {
        env.storage()
            .instance()
            .get(&DataKey::StorageVersion)
            .ok_or(Error::NotInitialized)
    }

    pub fn admin(env: Env) -> Result<Address, Error> {
        admin(&env)
    }

    pub fn roles_bound(env: Env) -> bool {
        env.storage().instance().has(&DataKey::Roles)
    }

    pub fn trove_manager(env: Env) -> Result<Address, Error> {
        Ok(roles(&env)?.trove_manager)
    }

    pub fn borrower_operations(env: Env) -> Result<Address, Error> {
        Ok(roles(&env)?.borrower_operations)
    }

    pub fn matches_components(
        env: Env,
        trove_manager: Address,
        borrower_operations: Address,
    ) -> Result<bool, Error> {
        let value = roles(&env)?;
        Ok(
            value.trove_manager == trove_manager
                && value.borrower_operations == borrower_operations,
        )
    }

    pub fn base_uri(env: Env) -> String {
        let value = Base::base_uri(&env);
        extend_instance(&env);
        value
    }

    /// Admin-only: the on-chain metadata renderer `token_uri` delegates to,
    /// like Ebisu's `updateMetadataNFT`. It only affects presentation. The
    /// renderer's BranchManager must already be bound and name this NFT.
    pub fn set_renderer(env: Env, admin: Address, renderer: Address) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        if !renderer_belongs_here(&env, &renderer) {
            return Err(Error::InvalidRenderer);
        }
        env.storage().instance().set(&DataKey::Renderer, &renderer);
        RendererUpdated { renderer }.publish(&env);
        extend_instance(&env);
        Ok(())
    }

    pub fn renderer(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Renderer)
    }

    pub fn extend_ttl(env: Env) {
        extend_instance(&env);
    }

    pub fn propose_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        upgradeable::propose_upgrade(&env, &new_wasm_hash)?;
        Ok(())
    }

    pub fn cancel_upgrade(env: Env, admin: Address) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        upgradeable::cancel_upgrade(&env);
        Ok(())
    }

    pub fn execute_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        upgradeable::execute_upgrade(&env, &new_wasm_hash)?;
        Ok(())
    }

    pub fn pending_upgrade(env: Env) -> Option<PendingUpgrade> {
        upgradeable::pending_upgrade(&env)
    }

    pub fn upgrade_timelock() -> u64 {
        upgradeable::upgrade_timelock()
    }
}

impl From<UpgradeError> for Error {
    fn from(error: UpgradeError) -> Self {
        match error {
            UpgradeError::NoPendingUpgrade => Self::NoPendingUpgrade,
            UpgradeError::InvalidUpgradeWasmHash => Self::InvalidUpgradeWasmHash,
            UpgradeError::UpgradeTimelockNotElapsed => Self::UpgradeTimelockNotElapsed,
            UpgradeError::ArithmeticOverflow => Self::UpgradeArithmeticOverflow,
        }
    }
}

#[cfg(test)]
mod test;

#[contractimpl]
impl TroveNft {
    pub fn admin_registry(env: Env) -> Address {
        protocol_shared::governance::registry(&env)
    }
}
