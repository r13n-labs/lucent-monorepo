use crate::troves::OrderingHint;
use soroban_sdk::{contractclient, Address, Env};

#[contractclient(name = "SortedTrovesClient")]
pub trait SortedTrovesInterface {
    fn trove_manager(env: Env) -> Address;
    fn size(env: Env) -> u64;
    fn head(env: Env) -> Option<u32>;
    fn tail(env: Env) -> Option<u32>;
    fn previous(env: Env, trove_id: u32) -> Option<u32>;
    fn next(env: Env, trove_id: u32) -> Option<u32>;
    fn contains(env: Env, trove_id: u32) -> bool;
    fn extend_ttl(env: Env);
    fn extend_node_ttl(env: Env, trove_id: u32);
    fn insert(env: Env, operator: Address, trove_id: u32, annual_rate: i128, hint: OrderingHint);
    fn remove(env: Env, operator: Address, trove_id: u32);
    fn reinsert(env: Env, operator: Address, trove_id: u32, annual_rate: i128, hint: OrderingHint);
}
