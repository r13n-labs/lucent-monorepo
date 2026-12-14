#![no_std]
use soroban_sdk::{
    contract, contractimpl, Address, Bytes, BytesN, Env, IntoVal, Map, TryFromVal, Val, Vec,
};

fn remap(env: &Env, value: Val, addresses: &Vec<(Address, Address)>) -> Val {
    if let Ok(address) = Address::try_from_val(env, &value) {
        for (old, new) in addresses.iter() {
            if address == old {
                return new.into_val(env);
            }
        }
    } else if let Ok(values) = Vec::<Val>::try_from_val(env, &value) {
        let mut result = Vec::<Val>::new(env);
        for item in values.iter() {
            result.push_back(remap(env, item, addresses));
        }
        return result.into_val(env);
    } else if let Ok(values) = Map::<Val, Val>::try_from_val(env, &value) {
        let mut result = Map::<Val, Val>::new(env);
        for (key, item) in values.iter() {
            result.set(remap(env, key, addresses), remap(env, item, addresses));
        }
        return result.into_val(env);
    }
    value
}

#[contract]
pub struct OracleStateImport;

#[contractimpl]
impl OracleStateImport {
    /// Install a captured provider's storage, then replace this test fixture
    /// with that provider's recorded Wasm (including any address relocation).
    /// This cannot run on public networks.
    pub fn __constructor(
        env: Env,
        deployer: Address,
        instance: Map<Val, Val>,
        persistent: Vec<(Val, Val)>,
        temporary: Vec<(Val, Val)>,
        addresses: Vec<(Address, Address)>,
        wasm_hash: BytesN<32>,
    ) {
        let local_network = env.crypto().sha256(&Bytes::from_slice(
            &env,
            b"Standalone Network ; February 2017",
        ));
        assert_eq!(env.ledger().network_id(), local_network.to_bytes());
        deployer.require_auth();
        for (key, value) in instance.iter() {
            env.storage().instance().set(
                &remap(&env, key, &addresses),
                &remap(&env, value, &addresses),
            );
        }
        for (key, value) in persistent.iter() {
            env.storage().persistent().set(
                &remap(&env, key, &addresses),
                &remap(&env, value, &addresses),
            );
        }
        for (key, value) in temporary.iter() {
            env.storage().temporary().set(
                &remap(&env, key, &addresses),
                &remap(&env, value, &addresses),
            );
        }
        env.deployer().update_current_contract_wasm(wasm_hash);
    }
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use soroban_sdk::{
        symbol_short,
        testutils::{Address as _, EnvTestConfig, Ledger},
    };

    #[test]
    fn remaps_nested_addresses_and_reorders_map_keys_without_changing_values() {
        let env = Env::default();
        let old = Address::generate(&env);
        let new = Address::generate(&env);
        let other = Address::generate(&env);
        let addresses = Vec::from_array(&env, [(old.clone(), new.clone())]);
        let mut nested = Map::<Val, Val>::new(&env);
        nested.set(old.clone().into_val(&env), 123_i128.into_val(&env));
        nested.set(other.clone().into_val(&env), old.clone().into_val(&env));
        let values = Vec::<Val>::from_array(
            &env,
            [
                old.into_val(&env),
                nested.into_val(&env),
                456_u64.into_val(&env),
            ],
        );
        let mapped =
            Vec::<Val>::try_from_val(&env, &remap(&env, values.into_val(&env), &addresses))
                .unwrap();
        assert_eq!(
            Address::try_from_val(&env, &mapped.get(0).unwrap()).unwrap(),
            new
        );
        let mapped_map = Map::<Val, Val>::try_from_val(&env, &mapped.get(1).unwrap()).unwrap();
        assert_eq!(mapped_map.len(), 2);
        assert_eq!(
            i128::try_from_val(&env, &mapped_map.get(new.clone().into_val(&env)).unwrap()).unwrap(),
            123
        );
        assert_eq!(
            Address::try_from_val(&env, &mapped_map.get(other.into_val(&env)).unwrap()).unwrap(),
            new
        );
        assert_eq!(
            u64::try_from_val(&env, &mapped.get(2).unwrap()).unwrap(),
            456
        );
        let symbol: Val = symbol_short!("XLM").into_val(&env);
        assert_eq!(
            soroban_sdk::Symbol::try_from_val(&env, &remap(&env, symbol, &addresses)).unwrap(),
            symbol_short!("XLM")
        );
    }

    fn rejected_constructor(network: &[u8], authorize: bool) {
        let mut env = Env::default();
        env.set_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        let hash = env.crypto().sha256(&Bytes::from_slice(&env, network));
        env.ledger().set_network_id(hash.to_array());
        if authorize {
            env.mock_all_auths_allowing_non_root_auth();
        }
        let deployer = Address::generate(&env);
        env.register(
            OracleStateImport,
            (
                &deployer,
                &Map::<Val, Val>::new(&env),
                &Vec::<(Val, Val)>::new(&env),
                &Vec::<(Val, Val)>::new(&env),
                &Vec::<(Address, Address)>::new(&env),
                &BytesN::from_array(&env, &[0; 32]),
            ),
        );
    }

    #[test]
    #[should_panic(expected = "assertion `left == right` failed")]
    fn rejects_public_network_even_with_authorization() {
        rejected_constructor(b"Public Global Stellar Network ; September 2015", true);
    }

    #[test]
    #[should_panic(expected = "Error(Auth, InvalidAction)")]
    fn rejects_missing_deployer_authorization_on_local_network() {
        // No mocked auth: fail before storage writes or Wasm replacement.
        rejected_constructor(b"Standalone Network ; February 2017", false);
    }
}
