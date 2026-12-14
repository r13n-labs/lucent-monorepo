//! A trove's card values and the `token_uri` document: base64 JSON metadata
//! whose image is the base64 SVG, the layout Ebisu's MetadataNFT returns.

use alloc::vec::Vec;
use protocol_shared::troves::RATE_SCALE;

use crate::art::{self, Sky};
use crate::text::{base64, Sink};

const TOKEN_DECIMALS: u32 = 7;

/// Every value is printed from integers; strings are fixed labels, digits or
/// a base32 strkey, so the SVG and JSON need no escaping.
pub struct Card<'a> {
    pub id: u32,
    pub network: &'a str,
    pub zombie: bool,
    pub collateral: i128,
    pub debt: i128,
    pub annual_interest_rate: i128,
    /// Owner strkey (G… or C…).
    pub owner: &'a [u8],
    /// Collateral ratio scaled by `RATE_SCALE`, when the trove has debt and
    /// a price is available.
    pub collateral_ratio: Option<i128>,
    pub minimum_collateral_ratio: i128,
    pub critical_collateral_ratio: i128,
}

impl Card<'_> {
    pub fn id_digits<'b>(&self, buffer: &'b mut [u8; 10]) -> &'b [u8] {
        let mut at = buffer.len();
        let mut rest = self.id;
        loop {
            at -= 1;
            buffer[at] = b'0' + (rest % 10) as u8;
            rest /= 10;
            if rest == 0 {
                return &buffer[at..];
            }
        }
    }

    pub fn status_label(&self) -> &'static str {
        if self.zombie {
            "Below min debt"
        } else {
            "Active"
        }
    }

    /// The app's risk bands: near liquidation below 110% of MCR, moderate
    /// below CCR. Without a ratio a zombie trove is amber.
    pub fn sky(&self) -> Sky {
        match self.collateral_ratio {
            Some(ratio)
                if ratio < ceil_div(self.minimum_collateral_ratio.saturating_mul(11), 10) =>
            {
                Sky::Red
            }
            Some(ratio) if ratio < self.critical_collateral_ratio => Sky::Amber,
            _ if self.zombie => Sky::Amber,
            _ => Sky::Sunrise,
        }
    }

    pub fn collateral(&self, out: &mut Vec<u8>) {
        token_amount(out, self.collateral);
    }

    pub fn debt(&self, out: &mut Vec<u8>) {
        token_amount(out, self.debt);
    }

    pub fn interest_rate(&self, out: &mut Vec<u8>) {
        percent(out, self.annual_interest_rate);
    }

    /// `GABC…WXYZ`, as the app shortens addresses.
    pub fn owner(&self, out: &mut Vec<u8>) {
        let owner = self.owner;
        if owner.len() <= 12 {
            out.put(owner);
        } else {
            out.put(&owner[..4]);
            out.put("…".as_bytes());
            out.put(&owner[owner.len() - 4..]);
        }
    }

    fn attribute(out: &mut Vec<u8>, first: bool, name: &str, value: impl FnOnce(&mut Vec<u8>)) {
        out.put(if first { b"{" } else { b",{" });
        out.put(b"\"trait_type\":\"");
        out.put(name.as_bytes());
        out.put(b"\",\"value\":\"");
        value(out);
        out.put(b"\"}");
    }

    /// `data:application/json;base64,…` with the image inline.
    pub fn token_uri(&self) -> Vec<u8> {
        let mut svg = Vec::with_capacity(128 * 1024);
        art::svg(&mut svg, self);
        let mut json = Vec::with_capacity(svg.len() / 3 * 4 + 2048);
        json.put(b"{\"name\":\"Lucent XLM Trove #");
        json.uint(self.id as u64);
        json.put(b"\",\"description\":\"Ownership certificate for Lucent XLM trove #");
        json.uint(self.id as u64);
        json.put(b" on Stellar ");
        json.put(self.network.as_bytes());
        json.put(
            b". The holder controls the trove's XLM collateral and starUSD debt. The card \
and attributes are rendered on-chain from the Lucent contracts each time this metadata \
is read; check the app before trading.\",\"image\":\"data:image/svg+xml;base64,",
        );
        base64(&mut json, &svg);
        json.put(b"\",\"attributes\":[");
        Self::attribute(&mut json, true, "Status", |out| {
            out.put(self.status_label().as_bytes())
        });
        Self::attribute(&mut json, false, "Collateral (XLM)", |out| {
            self.collateral(out)
        });
        Self::attribute(&mut json, false, "Debt (starUSD)", |out| self.debt(out));
        Self::attribute(&mut json, false, "Interest Rate", |out| {
            self.interest_rate(out);
            out.put(b"%");
        });
        if let Some(ratio) = self.collateral_ratio {
            Self::attribute(&mut json, false, "Collateral Ratio", |out| {
                percent(out, ratio);
                out.put(b"%");
            });
        }
        json.put(b"]}");
        let mut out = Vec::with_capacity(json.len() / 3 * 4 + 64);
        out.put(b"data:application/json;base64,");
        base64(&mut out, &json);
        out
    }
}

fn ceil_div(value: i128, divisor: i128) -> i128 {
    value / divisor + i128::from(value % divisor != 0)
}

/// Seven-decimal amount rounded half up to two places, e.g. `1000.00`.
fn token_amount(out: &mut Vec<u8>, value: i128) {
    let factor = 10u128.pow(TOKEN_DECIMALS - 2);
    out.decimal((value.unsigned_abs() + factor / 2) / factor, 2);
}

/// A `RATE_SCALE` fraction as a percent with up to two decimals and trailing
/// zeros trimmed, e.g. `5`, `5.5`, `520.53`.
fn percent(out: &mut Vec<u8>, rate: i128) {
    let hundredths = rate.unsigned_abs().saturating_mul(10_000) / RATE_SCALE as u128;
    match hundredths % 100 {
        0 => out.uint(u64::try_from(hundredths / 100).unwrap_or(u64::MAX)),
        cents if cents % 10 == 0 => out.decimal(hundredths / 10, 1),
        _ => out.decimal(hundredths, 2),
    }
}
