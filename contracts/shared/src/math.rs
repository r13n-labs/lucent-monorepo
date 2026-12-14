use soroban_sdk::{Env, U256};

use crate::troves::RATE_SCALE;

pub const ONE_YEAR_SECONDS: u64 = 365 * 24 * 60 * 60;
pub const MAX_PROTOCOL_AMOUNT: i128 = 1_000_000_000_000_000_000_000_000;
pub const MAX_DECIMAL_POW_EXPONENT: u64 = 525_600_000;

#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum MathError {
    InvalidInput,
    DivisionByZero,
    Overflow,
}

fn nonnegative(value: i128) -> Result<u128, MathError> {
    if value < 0 {
        Err(MathError::InvalidInput)
    } else {
        Ok(value as u128)
    }
}

fn to_i128(value: &U256) -> Result<i128, MathError> {
    let value = value.to_u128().ok_or(MathError::Overflow)?;
    i128::try_from(value).map_err(|_| MathError::Overflow)
}

pub fn mul_div_floor(
    env: &Env,
    multiplicand: i128,
    multiplier: i128,
    denominator: i128,
) -> Result<i128, MathError> {
    if denominator <= 0 {
        return Err(MathError::DivisionByZero);
    }
    let numerator = U256::from_u128(env, nonnegative(multiplicand)?)
        .mul(&U256::from_u128(env, nonnegative(multiplier)?));
    let quotient = numerator.div(&U256::from_u128(env, denominator as u128));
    to_i128(&quotient)
}

pub fn mul_div_ceil(
    env: &Env,
    multiplicand: i128,
    multiplier: i128,
    denominator: i128,
) -> Result<i128, MathError> {
    if denominator <= 0 {
        return Err(MathError::DivisionByZero);
    }
    let denominator = U256::from_u128(env, denominator as u128);
    let numerator = U256::from_u128(env, nonnegative(multiplicand)?)
        .mul(&U256::from_u128(env, nonnegative(multiplier)?));
    let quotient = numerator.div(&denominator);
    let remainder = numerator.rem_euclid(&denominator);
    let rounded = if remainder.to_u128() == Some(0) {
        quotient
    } else {
        quotient.add(&U256::from_u32(env, 1))
    };
    to_i128(&rounded)
}

pub fn mul3_div_floor(
    env: &Env,
    a: i128,
    b: i128,
    c: u64,
    denominator: i128,
) -> Result<i128, MathError> {
    if denominator <= 0 {
        return Err(MathError::DivisionByZero);
    }
    let numerator = U256::from_u128(env, nonnegative(a)?)
        .mul(&U256::from_u128(env, nonnegative(b)?))
        .mul(&U256::from_u128(env, c as u128));
    to_i128(&numerator.div(&U256::from_u128(env, denominator as u128)))
}

pub fn mul3_div_ceil(
    env: &Env,
    a: i128,
    b: i128,
    c: u64,
    denominator: i128,
) -> Result<i128, MathError> {
    if denominator <= 0 {
        return Err(MathError::DivisionByZero);
    }
    let denominator = U256::from_u128(env, denominator as u128);
    let numerator = U256::from_u128(env, nonnegative(a)?)
        .mul(&U256::from_u128(env, nonnegative(b)?))
        .mul(&U256::from_u128(env, c as u128));
    let quotient = numerator.div(&denominator);
    let remainder = numerator.rem_euclid(&denominator);
    let rounded = if remainder.to_u128() == Some(0) {
        quotient
    } else {
        quotient.add(&U256::from_u32(env, 1))
    };
    to_i128(&rounded)
}

pub fn collateral_ratio(
    env: &Env,
    collateral: i128,
    debt: i128,
    price: i128,
) -> Result<i128, MathError> {
    if collateral < 0 || debt < 0 || price <= 0 {
        return Err(MathError::InvalidInput);
    }
    if debt == 0 {
        return Ok(i128::MAX);
    }
    mul_div_floor(env, collateral, price, debt)
}

pub fn annual_interest_floor(
    env: &Env,
    debt: i128,
    annual_rate: i128,
    elapsed_seconds: u64,
) -> Result<i128, MathError> {
    let denominator = (ONE_YEAR_SECONDS as i128)
        .checked_mul(RATE_SCALE)
        .ok_or(MathError::Overflow)?;
    mul3_div_floor(env, debt, annual_rate, elapsed_seconds, denominator)
}

pub fn annual_interest_ceil(
    env: &Env,
    debt: i128,
    annual_rate: i128,
    elapsed_seconds: u64,
) -> Result<i128, MathError> {
    let denominator = (ONE_YEAR_SECONDS as i128)
        .checked_mul(RATE_SCALE)
        .ok_or(MathError::Overflow)?;
    mul3_div_ceil(env, debt, annual_rate, elapsed_seconds, denominator)
}

/// Fixed-point multiplication with half-up rounding, used only by decay
/// exponentiation to match Ebisu's minute-decay behavior.
pub fn decimal_mul_half_up(env: &Env, x: i128, y: i128) -> Result<i128, MathError> {
    let product = U256::from_u128(env, nonnegative(x)?).mul(&U256::from_u128(env, nonnegative(y)?));
    let rounded = product.add(&U256::from_u128(env, (RATE_SCALE / 2) as u128));
    to_i128(&rounded.div(&U256::from_u128(env, RATE_SCALE as u128)))
}

pub fn decimal_pow(env: &Env, base: i128, exponent: u64) -> Result<i128, MathError> {
    if !(0..=RATE_SCALE).contains(&base) {
        return Err(MathError::InvalidInput);
    }
    let mut exponent = exponent.min(MAX_DECIMAL_POW_EXPONENT);
    if exponent == 0 {
        return Ok(RATE_SCALE);
    }

    let mut x = base;
    let mut y = RATE_SCALE;
    while exponent > 1 {
        if exponent.is_multiple_of(2) {
            x = decimal_mul_half_up(env, x, x)?;
            exponent /= 2;
        } else {
            y = decimal_mul_half_up(env, x, y)?;
            x = decimal_mul_half_up(env, x, x)?;
            exponent = (exponent - 1) / 2;
        }
    }
    decimal_mul_half_up(env, x, y)
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn multiplication_rounding_is_explicit() {
        let env = Env::default();
        assert_eq!(mul_div_floor(&env, 10, 10, 6), Ok(16));
        assert_eq!(mul_div_ceil(&env, 10, 10, 6), Ok(17));
        assert_eq!(mul_div_ceil(&env, 10, 10, 5), Ok(20));
    }

    #[test]
    fn collateral_ratio_uses_rate_precision() {
        let env = Env::default();
        let coll = 2 * 10_000_000;
        let debt = 100 * 10_000_000;
        let price = 100 * RATE_SCALE;
        assert_eq!(
            collateral_ratio(&env, coll, debt, price),
            Ok(2 * RATE_SCALE)
        );
        assert_eq!(collateral_ratio(&env, coll, 0, price), Ok(i128::MAX));
    }

    #[test]
    fn individual_interest_rounds_down_and_aggregate_rounds_up() {
        let env = Env::default();
        let debt = 2_000 * 10_000_000;
        let rate = RATE_SCALE / 20;
        assert_eq!(
            annual_interest_floor(&env, debt, rate, ONE_YEAR_SECONDS),
            Ok(100 * 10_000_000)
        );
        assert_eq!(annual_interest_floor(&env, 1, 1, 1), Ok(0));
        assert_eq!(annual_interest_ceil(&env, 1, 1, 1), Ok(1));
    }

    #[test]
    fn decimal_pow_has_expected_boundaries() {
        let env = Env::default();
        assert_eq!(decimal_pow(&env, RATE_SCALE - 1, 0), Ok(RATE_SCALE));
        assert_eq!(decimal_pow(&env, RATE_SCALE, 100), Ok(RATE_SCALE));
        assert_eq!(decimal_pow(&env, 0, 100), Ok(0));
    }
}
