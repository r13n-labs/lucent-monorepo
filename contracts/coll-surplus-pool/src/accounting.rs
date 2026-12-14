use soroban_sdk::{token::TokenClient, Address, Env};

use crate::{storage, Error, Reconciliation};

pub(crate) fn actual_balance(env: &Env) -> Result<i128, Error> {
    let collateral = storage::read_collateral(env)?;
    Ok(TokenClient::new(env, &collateral).balance(&env.current_contract_address()))
}

pub(crate) fn reconciliation(env: &Env) -> Result<Reconciliation, Error> {
    let total_accounted = storage::read_total_accounted(env)?;
    let actual_balance = actual_balance(env)?;
    let solvent = actual_balance >= total_accounted;
    let unaccounted_balance = if solvent {
        actual_balance
            .checked_sub(total_accounted)
            .ok_or(Error::ArithmeticUnderflow)?
    } else {
        0
    };
    Ok(Reconciliation {
        total_accounted,
        actual_balance,
        unaccounted_balance,
        solvent,
    })
}

pub(crate) fn require_solvency(env: &Env, expected: i128) -> Result<(), Error> {
    let actual = actual_balance(env)?;
    if actual < expected {
        return Err(Error::InsufficientCollateral);
    }
    Ok(())
}

pub(crate) fn validate_account(env: &Env, account: &Address) -> Result<(), Error> {
    if *account == env.current_contract_address() || *account == storage::read_collateral(env)? {
        return Err(Error::InvalidAccount);
    }
    Ok(())
}
