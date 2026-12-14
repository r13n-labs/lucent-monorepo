//! Narrow governance fixture for component unit tests. Full handover tests
//! use the real CollateralRegistry and real contract authorization.
use soroban_sdk::{contract, contractimpl, symbol_short, Address, Env};

#[contract]
pub struct TestAdminRegistry;

#[contractimpl]
impl TestAdminRegistry {
    pub fn __constructor(env: Env, admin: Address) {
        env.storage()
            .instance()
            .set(&symbol_short!("admin"), &admin);
    }

    pub fn lucent_admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&symbol_short!("admin"))
            .unwrap()
    }
}

pub fn admin_registry(env: &Env, admin: &Address) -> Address {
    env.register(TestAdminRegistry, (admin,))
}
