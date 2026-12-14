#![no_std]

use protocol_shared::{
    stablecoin::StarUsdBranchOperators,
    upgradeable::{self, PendingUpgrade, UpgradeError},
};
use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error,
    token::StellarAssetClient, Address, BytesN, Env, Executable, Vec,
};

const INSTANCE_TTL_THRESHOLD: u32 = 120_960;
const CONTRACT_VERSION: u32 = 1;
const STORAGE_VERSION: u32 = 1;
// CollateralRegistry admits at most ten branches. Keep a second, local bound
// here so an upgraded or misconfigured registry cannot grow these
// authorization vectors without limit.
const MAX_AUTHORIZED_MINTERS: u32 = 20;
const MAX_AUTHORIZED_BURNERS: u32 = 40;

#[contractclient(name = "CollateralRegistryClient")]
pub trait CollateralRegistryInterface {
    fn lucent_admin(env: Env) -> Address;
    fn star_usd(env: Env) -> Address;
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Sac,
    CollateralRegistry,
    AuthorizedMinters,
    AuthorizedBurners,
    StorageVersion,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    // Reserved from the removed public initializer. Constructors cannot run
    // twice on-chain, so this code must not be reused by future upgrades.
    AlreadyInitialized = 1,
    NotInitialized = 2,
    RegistryAlreadySet = 3,
    RegistryNotSet = 4,
    NotAdmin = 5,
    InvalidAmount = 6,
    UnauthorizedMinter = 7,
    NoPendingUpgrade = 8,
    InvalidUpgradeWasmHash = 9,
    UpgradeTimelockNotElapsed = 10,
    InvalidAdmin = 11,
    InvalidSac = 12,
    InvalidCollateralRegistry = 13,
    RegistryStarUSDMismatch = 14,
    RegistryAdminMismatch = 15,
    ControllerNotSacAdmin = 16,
    UpgradeArithmeticOverflow = 17,
    UnauthorizedBurner = 18,
    InvalidBranchOperators = 19,
    BranchOperatorAlreadyRegistered = 20,
    BranchOperatorNotRegistered = 21,
    MaxBranchOperatorsReached = 22,
}

#[contract]
pub struct StarUSDController;

#[contractimpl]
impl StarUSDController {
    pub fn __constructor(env: Env, admin: Address, sac: Address) {
        if !is_valid_admin(&admin) {
            panic_with_error!(&env, Error::InvalidAdmin);
        }
        if !matches!(sac.executable(), Some(Executable::StellarAsset)) {
            panic_with_error!(&env, Error::InvalidSac);
        }

        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Sac, &sac);
        env.storage()
            .instance()
            .set(&DataKey::AuthorizedMinters, &Vec::<Address>::new(&env));
        env.storage()
            .instance()
            .set(&DataKey::AuthorizedBurners, &Vec::<Address>::new(&env));
        env.storage()
            .instance()
            .set(&DataKey::StorageVersion, &STORAGE_VERSION);
        extend_instance_ttl(&env);
    }

    pub fn set_collateral_registry(
        env: Env,
        admin: Address,
        registry: Address,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;

        if env.storage().instance().has(&DataKey::CollateralRegistry) {
            return Err(Error::RegistryAlreadySet);
        }
        if registry == env.current_contract_address()
            || !matches!(registry.executable(), Some(Executable::Wasm(_)))
        {
            return Err(Error::InvalidCollateralRegistry);
        }

        let sac = get_sac(&env)?;
        let sac_admin = match StellarAssetClient::new(&env, &sac).try_admin() {
            Ok(Ok(address)) => address,
            _ => return Err(Error::ControllerNotSacAdmin),
        };
        if sac_admin != env.current_contract_address() {
            return Err(Error::ControllerNotSacAdmin);
        }

        let registry_client = CollateralRegistryClient::new(&env, &registry);
        let registry_star_usd = match registry_client.try_star_usd() {
            Ok(Ok(address)) => address,
            _ => return Err(Error::InvalidCollateralRegistry),
        };
        if registry_star_usd != sac {
            return Err(Error::RegistryStarUSDMismatch);
        }

        let registry_admin = match registry_client.try_lucent_admin() {
            Ok(Ok(address)) => address,
            _ => return Err(Error::InvalidCollateralRegistry),
        };
        if registry_admin != get_admin(&env)? {
            return Err(Error::RegistryAdminMismatch);
        }

        env.storage()
            .instance()
            .set(&DataKey::CollateralRegistry, &registry);
        extend_instance_ttl(&env);

        Ok(())
    }

    pub fn mint(env: Env, operator: Address, to: Address, amount: i128) -> Result<(), Error> {
        require_positive_amount(amount)?;
        operator.require_auth();

        if !is_authorized(&env, &DataKey::AuthorizedMinters, &operator)? {
            return Err(Error::UnauthorizedMinter);
        }

        let sac = get_sac(&env)?;
        let token = StellarAssetClient::new(&env, &sac);
        token.mint(&to, &amount);

        Ok(())
    }

    /// Burns starUSD from an explicitly authorizing holder. Protocol role
    /// authorization and holder authorization are both required so no branch
    /// contract can confiscate balances outside the signed call tree.
    pub fn burn(env: Env, operator: Address, from: Address, amount: i128) -> Result<(), Error> {
        require_positive_amount(amount)?;
        operator.require_auth();
        from.require_auth();

        let collateral_registry = get_collateral_registry(&env)?;
        let can_burn = operator == collateral_registry
            || is_authorized(&env, &DataKey::AuthorizedBurners, &operator)?;
        if !can_burn {
            return Err(Error::UnauthorizedBurner);
        }

        StellarAssetClient::new(&env, &get_sac(&env)?).burn(&from, &amount);
        Ok(())
    }

    pub fn register_branch_operators(
        env: Env,
        registry: Address,
        operators: StarUsdBranchOperators,
    ) -> Result<(), Error> {
        require_registry(&env, &registry)?;
        validate_branch_operators(&env, &operators)?;

        let minters = [
            operators.borrower_operations.clone(),
            operators.active_pool.clone(),
        ];
        let burners = [
            operators.borrower_operations.clone(),
            operators.trove_manager.clone(),
            operators.stability_pool.clone(),
            operators.branch_manager.clone(),
        ];
        let unique_operators = [
            operators.borrower_operations.clone(),
            operators.active_pool.clone(),
            operators.trove_manager.clone(),
            operators.stability_pool.clone(),
            operators.branch_manager.clone(),
        ];
        for operator in unique_operators {
            if is_authorized_any(&env, &operator)? {
                return Err(Error::BranchOperatorAlreadyRegistered);
            }
        }

        let mut authorized_minters = authorized(&env, &DataKey::AuthorizedMinters)?;
        let mut authorized_burners = authorized(&env, &DataKey::AuthorizedBurners)?;
        if authorized_minters.len() > MAX_AUTHORIZED_MINTERS - 2
            || authorized_burners.len() > MAX_AUTHORIZED_BURNERS - 4
        {
            return Err(Error::MaxBranchOperatorsReached);
        }
        for operator in minters {
            authorized_minters.push_back(operator);
        }
        for operator in burners {
            authorized_burners.push_back(operator);
        }
        env.storage()
            .instance()
            .set(&DataKey::AuthorizedMinters, &authorized_minters);
        env.storage()
            .instance()
            .set(&DataKey::AuthorizedBurners, &authorized_burners);
        extend_instance_ttl(&env);
        Ok(())
    }

    pub fn is_authorized_minter(env: Env, operator: Address) -> Result<bool, Error> {
        is_authorized(&env, &DataKey::AuthorizedMinters, &operator)
    }

    pub fn is_authorized_burner(env: Env, operator: Address) -> Result<bool, Error> {
        is_authorized(&env, &DataKey::AuthorizedBurners, &operator)
    }

    pub fn extend_ttl(env: Env) {
        extend_instance_ttl(&env);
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

    pub fn propose_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_upgrade_admin(&env, &admin)?;
        upgradeable::propose_upgrade(&env, &new_wasm_hash)?;

        Ok(())
    }

    pub fn cancel_upgrade(env: Env, admin: Address) -> Result<(), Error> {
        require_upgrade_admin(&env, &admin)?;
        upgradeable::cancel_upgrade(&env);

        Ok(())
    }

    pub fn execute_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_upgrade_admin(&env, &admin)?;
        upgradeable::execute_upgrade(&env, &new_wasm_hash)?;

        Ok(())
    }

    pub fn pending_upgrade(env: Env) -> Option<PendingUpgrade> {
        upgradeable::pending_upgrade(&env)
    }

    pub fn upgrade_timelock() -> u64 {
        upgradeable::upgrade_timelock()
    }

    pub fn sac(env: Env) -> Result<Address, Error> {
        get_sac(&env)
    }

    pub fn collateral_registry(env: Env) -> Result<Address, Error> {
        get_collateral_registry(&env)
    }

    pub fn admin(env: Env) -> Result<Address, Error> {
        get_admin(&env)
    }
}

fn get_admin(env: &Env) -> Result<Address, Error> {
    if let Ok(registry) = get_collateral_registry(env) {
        return match CollateralRegistryClient::new(env, &registry).try_lucent_admin() {
            Ok(Ok(admin)) => Ok(admin),
            _ => Err(Error::InvalidCollateralRegistry),
        };
    }
    // The bootstrap wallet is used only before the one-time registry binding.
    env.storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(Error::NotInitialized)
}

fn get_sac(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Sac)
        .ok_or(Error::NotInitialized)
}

fn get_collateral_registry(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::CollateralRegistry)
        .ok_or(Error::RegistryNotSet)
}

fn authorized(env: &Env, key: &DataKey) -> Result<Vec<Address>, Error> {
    env.storage()
        .instance()
        .get(key)
        .ok_or(Error::NotInitialized)
}

fn is_authorized(env: &Env, key: &DataKey, operator: &Address) -> Result<bool, Error> {
    Ok(authorized(env, key)?.first_index_of(operator).is_some())
}

fn is_authorized_any(env: &Env, operator: &Address) -> Result<bool, Error> {
    Ok(is_authorized(env, &DataKey::AuthorizedMinters, operator)?
        || is_authorized(env, &DataKey::AuthorizedBurners, operator)?)
}

fn require_registry(env: &Env, registry: &Address) -> Result<(), Error> {
    if get_collateral_registry(env)? != *registry {
        return Err(Error::InvalidCollateralRegistry);
    }
    registry.require_auth();
    Ok(())
}

fn validate_branch_operators(env: &Env, operators: &StarUsdBranchOperators) -> Result<(), Error> {
    let values = [
        &operators.borrower_operations,
        &operators.active_pool,
        &operators.trove_manager,
        &operators.stability_pool,
        &operators.branch_manager,
    ];
    for (index, operator) in values.iter().enumerate() {
        if !matches!(operator.executable(), Some(Executable::Wasm(_)))
            || **operator == env.current_contract_address()
            || values
                .iter()
                .skip(index + 1)
                .any(|other| *operator == *other)
        {
            return Err(Error::InvalidBranchOperators);
        }
    }
    Ok(())
}

fn require_admin(env: &Env, admin: &Address) -> Result<(), Error> {
    let stored_admin = get_admin(env)?;
    if stored_admin != *admin {
        return Err(Error::NotAdmin);
    }
    admin.require_auth();
    Ok(())
}

fn require_upgrade_admin(env: &Env, admin: &Address) -> Result<(), Error> {
    require_admin(env, admin)
}

fn require_positive_amount(amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        return Err(Error::InvalidAmount);
    }
    Ok(())
}

fn is_valid_admin(admin: &Address) -> bool {
    matches!(
        admin.executable(),
        Some(Executable::Account) | Some(Executable::Wasm(_))
    )
}

fn extend_instance_ttl(env: &Env) {
    let max_ttl = env.storage().max_ttl();
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, max_ttl);
}

impl From<UpgradeError> for Error {
    fn from(error: UpgradeError) -> Self {
        match error {
            UpgradeError::NoPendingUpgrade => Error::NoPendingUpgrade,
            UpgradeError::InvalidUpgradeWasmHash => Error::InvalidUpgradeWasmHash,
            UpgradeError::UpgradeTimelockNotElapsed => Error::UpgradeTimelockNotElapsed,
            UpgradeError::ArithmeticOverflow => Error::UpgradeArithmeticOverflow,
        }
    }
}

#[cfg(test)]
mod test;
