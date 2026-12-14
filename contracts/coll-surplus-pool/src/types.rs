use soroban_sdk::contracttype;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reconciliation {
    pub total_accounted: i128,
    pub actual_balance: i128,
    pub unaccounted_balance: i128,
    pub solvent: bool,
}
