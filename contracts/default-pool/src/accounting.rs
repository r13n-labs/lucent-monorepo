use soroban_sdk::{token::TokenClient, Env};

use crate::{storage, Error, Reconciliation};

pub(crate) fn reconciliation(env: &Env) -> Result<Reconciliation, Error> {
    let accounted = storage::accounted_collateral(env)?;
    let actual = TokenClient::new(env, &storage::collateral_sac(env)?)
        .balance(&env.current_contract_address());
    let solvent = actual >= accounted;
    let unaccounted = if solvent {
        actual
            .checked_sub(accounted)
            .ok_or(Error::ArithmeticOverflow)?
    } else {
        0
    };
    Ok(Reconciliation {
        accounted,
        actual,
        unaccounted,
        solvent,
    })
}

pub(crate) fn require_solvent(env: &Env, required: i128) -> Result<(), Error> {
    let actual = TokenClient::new(env, &storage::collateral_sac(env)?)
        .balance(&env.current_contract_address());
    if actual < required {
        return Err(Error::TokenBalanceMismatch);
    }
    Ok(())
}
