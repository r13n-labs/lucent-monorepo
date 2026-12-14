use soroban_sdk::{contractclient, Address, Env, String};

use crate::troves::LatestTrove;

/// Branch-local transferable ownership for Lucent troves. Token IDs are the
/// same `u32` IDs used by TroveManager and SortedTroves.
#[contractclient(name = "TroveNftClient")]
pub trait TroveNftInterface {
    fn admin(env: Env) -> Address;
    fn trove_manager(env: Env) -> Address;
    fn borrower_operations(env: Env) -> Address;
    fn roles_bound(env: Env) -> bool;
    fn matches_components(env: Env, trove_manager: Address, borrower_operations: Address) -> bool;

    fn mint(env: Env, operator: Address, to: Address, token_id: u32);
    fn burn(env: Env, operator: Address, token_id: u32);
    fn extend_token_ttl(env: Env, token_id: u32);

    fn balance(env: Env, account: Address) -> u32;
    fn owner_of(env: Env, token_id: u32) -> Address;
    fn transfer(env: Env, from: Address, to: Address, token_id: u32);
    fn transfer_from(env: Env, spender: Address, from: Address, to: Address, token_id: u32);
    fn approve(
        env: Env,
        approver: Address,
        approved: Address,
        token_id: u32,
        live_until_ledger: u32,
    );
    fn approve_for_all(env: Env, owner: Address, operator: Address, live_until_ledger: u32);
    fn get_approved(env: Env, token_id: u32) -> Option<Address>;
    fn is_approved_for_all(env: Env, owner: Address, operator: Address) -> bool;
    fn name(env: Env) -> String;
    fn symbol(env: Env) -> String;
    fn base_uri(env: Env) -> String;
    fn token_uri(env: Env, token_id: u32) -> String;
}

/// Callback used by the Trove NFT after a successful transfer. The receiver
/// must authenticate `operator` as its bound Trove NFT before changing state.
#[contractclient(name = "TroveTransferReceiverClient")]
pub trait TroveTransferReceiverInterface {
    fn on_trove_transfer(env: Env, operator: Address, trove_id: u32, from: Address, to: Address);
}

/// On-chain metadata renderer bound to a Trove NFT, in the role of Ebisu's
/// `MetadataNFT`. The NFT passes the token's current owner and latest trove
/// state; the renderer returns the complete `token_uri`. Its BranchManager
/// must name the Trove NFT it is bound to.
#[contractclient(name = "TroveNftRendererClient")]
pub trait TroveNftRendererInterface {
    fn branch_manager(env: Env) -> Address;
    fn token_uri(env: Env, token_id: u32, owner: Address, trove: LatestTrove) -> String;
}
