//! Per-field results.
//!
//! Soroban's `#[contracttype]` has no generics, so each payload type gets its
//! own enum from one macro. A field is `Ok(value)`, `Failed(code)` or, where it
//! does not apply, `Skipped`; a failed sub-read is therefore never confusable with a
//! value (an unset `Option`, a zero, an empty vector), and it never aborts the
//! other fields of the view.
// The payload enums are ABI types: boxing a payload would change the encoding
// and the variant sizes only matter to this contract's stack, which is small.
#![allow(clippy::large_enum_variant)]

use protocol_shared::{
    branch::RedemptionBranchState, price_feed::PriceFetch, registry::Branch, troves::LatestTrove,
};
use soroban_sdk::{contracttype, Address, InvokeError, Vec};

// `Failed(code)` carries the called contract's own `contracterror` code
// unchanged, or one of the reserved values below. The reserved values sit at
// the top of the `u32` range and cannot collide with a protocol error code
// (those are small integers).

/// The reply could not be decoded as the expected type (an ABI mismatch).
pub const FAILED_DECODE: u32 = u32::MAX - 1;
/// The call failed in the host or the callee without a contract error code: a
/// missing contract or function, a trap, a panic, a non-contract error.
pub const FAILED_HOST: u32 = u32::MAX;

/// A sub-read that either produced a value or a failure code.
pub type Outcome<T> = Result<T, u32>;

/// Collapses a generated `try_*` reply into a value or one failure code. `C` is
/// whichever conversion error the payload type reports for an undecodable reply.
pub fn outcome<T, C>(
    reply: Result<Result<T, C>, Result<soroban_sdk::Error, InvokeError>>,
) -> Outcome<T> {
    match reply {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(_)) => Err(FAILED_DECODE),
        Err(Ok(error)) => {
            if error.is_type(soroban_sdk::xdr::ScErrorType::Contract) {
                Err(error.get_code())
            } else {
                Err(FAILED_HOST)
            }
        }
        Err(Err(InvokeError::Contract(code))) => Err(code),
        Err(Err(InvokeError::Abort)) => Err(FAILED_HOST),
    }
}

macro_rules! read_type {
    ($(#[$meta:meta])* $name:ident, $($payload:tt)+) => {
        $(#[$meta])*
        #[contracttype]
        #[derive(Clone, Debug, Eq, PartialEq)]
        pub enum $name {
            /// The sub-read succeeded and returned this value.
            Ok($($payload)+),
            /// The sub-read failed; the code says how (see the constants).
            Failed(u32),
            /// The lens did not read this field because it does not apply to
            /// the state it found (a live price on a shut-down branch).
            Skipped,
        }

        impl From<Outcome<$($payload)+>> for $name {
            fn from(value: Outcome<$($payload)+>) -> Self {
                match value {
                    Ok(inner) => Self::Ok(inner),
                    Err(code) => Self::Failed(code),
                }
            }
        }
    };
}

read_type!(ReadBool, bool);
read_type!(ReadU32, u32);
read_type!(ReadU64, u64);
read_type!(ReadI128, i128);
read_type!(ReadAddress, Address);
read_type!(ReadOptionU32, Option<u32>);
read_type!(ReadAddresses, Vec<Address>);
read_type!(ReadPriceFetch, PriceFetch);
read_type!(ReadBranch, Branch);
read_type!(ReadRedemptionState, RedemptionBranchState);
read_type!(ReadLatestTrove, LatestTrove);
