use protocol_shared::{
    ordering::SortedTrovesClient,
    troves::{OrderingHint, TroveStatus},
};
use soroban_sdk::Env;

use crate::{error::Error, storage, views};

fn client<'a>(env: &'a Env) -> Result<SortedTrovesClient<'a>, Error> {
    Ok(SortedTrovesClient::new(
        env,
        &storage::roles(env)?.sorted_troves,
    ))
}

pub(crate) fn insert(env: &Env, id: u32, hint: &OrderingHint) -> Result<(), Error> {
    let trove = storage::trove(env, id)?;
    if trove.status != TroveStatus::Active {
        return Err(Error::InvalidTroveState);
    }
    let rate = views::trove_rate(env, &trove)?;
    client(env)?.insert(&env.current_contract_address(), &id, &rate, hint);
    Ok(())
}

pub(crate) fn remove(env: &Env, id: u32) -> Result<(), Error> {
    client(env)?.remove(&env.current_contract_address(), &id);
    Ok(())
}

pub(crate) fn reinsert(env: &Env, id: u32, hint: &OrderingHint) -> Result<(), Error> {
    let trove = storage::trove(env, id)?;
    let rate = views::trove_rate(env, &trove)?;
    client(env)?.reinsert(&env.current_contract_address(), &id, &rate, hint);
    Ok(())
}
