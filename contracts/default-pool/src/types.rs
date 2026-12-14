use soroban_sdk::contracttype;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reconciliation {
    pub accounted: i128,
    pub actual: i128,
    pub unaccounted: i128,
    pub solvent: bool,
}
