//! Output buffer helpers: decimal formatting and base64. Wasm has native
//! 64-bit arithmetic but no 128-bit, so digits are printed with `u64`.

use alloc::vec::Vec;

use crate::fixed::{Fx, ONE};

pub trait Sink {
    fn put(&mut self, bytes: &[u8]);

    fn uint(&mut self, value: u64) {
        let mut digits = [0u8; 20];
        let mut at = digits.len();
        let mut rest = value;
        loop {
            at -= 1;
            digits[at] = b'0' + (rest % 10) as u8;
            rest /= 10;
            if rest == 0 {
                break;
            }
        }
        self.put(&digits[at..]);
    }

    /// `whole.fraction` with exactly `places` (at most 8) fraction digits.
    fn decimal(&mut self, value: u128, places: u32) {
        let scale = 10u128.pow(places);
        let whole = value / scale;
        self.uint(u64::try_from(whole).unwrap_or(u64::MAX));
        if places > 0 {
            self.put(b".");
            let mut fraction = (value % scale) as u64;
            let mut digits = [b'0'; 8];
            for at in (0..places as usize).rev() {
                digits[at] = b'0' + (fraction % 10) as u8;
                fraction /= 10;
            }
            self.put(&digits[..places as usize]);
        }
    }

    /// Q48 rounded to one decimal, printed like JavaScript's
    /// `(Math.round(v * 10) / 10).toString()`.
    fn coord(&mut self, value: Fx) {
        self.tenths(tenths(value));
    }

    /// A whole number of tenths, printed like `coord`.
    fn tenths(&mut self, tenths: i64) {
        if tenths < 0 {
            self.put(b"-");
        }
        let magnitude = tenths.unsigned_abs();
        self.uint(magnitude / 10);
        if !magnitude.is_multiple_of(10) {
            self.put(&[b'.', b'0' + (magnitude % 10) as u8]);
        }
    }

    /// Non-negative Q48 printed like JavaScript's `v.toFixed(2)`.
    fn fixed2(&mut self, value: Fx) {
        let hundredths = ((value as i64)
            .wrapping_mul(100)
            .wrapping_add(ONE as i64 >> 1)
            >> 48) as u64;
        self.uint(hundredths / 100);
        self.put(&[
            b'.',
            b'0' + (hundredths / 10 % 10) as u8,
            b'0' + (hundredths % 10) as u8,
        ]);
    }
}

/// Q48 rounded half up to tenths. Card coordinates stay below 2^58, so the
/// scaling fits native i64.
pub fn tenths(value: Fx) -> i64 {
    (value as i64)
        .wrapping_mul(10)
        .wrapping_add(ONE as i64 >> 1)
        >> 48
}

impl Sink for Vec<u8> {
    fn put(&mut self, bytes: &[u8]) {
        self.extend_from_slice(bytes);
    }
}

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Appends standard padded base64 of `input` to `out`.
pub fn base64(out: &mut Vec<u8>, input: &[u8]) {
    let start = out.len();
    out.resize(start + input.len().div_ceil(3) * 4, b'=');
    let encoded = &mut out[start..];
    let chunks = input.chunks_exact(3);
    let tail = chunks.remainder();
    for (source, target) in chunks.zip(encoded.chunks_exact_mut(4)) {
        if let ([a, b, c], [w, x, y, z]) = (source, target) {
            let bits = (*a as usize) << 16 | (*b as usize) << 8 | *c as usize;
            *w = ALPHABET[bits >> 18 & 63];
            *x = ALPHABET[bits >> 12 & 63];
            *y = ALPHABET[bits >> 6 & 63];
            *z = ALPHABET[bits & 63];
        }
    }
    if let Some(&first) = tail.first() {
        let last = encoded.len() - 4;
        let second = tail.get(1).copied();
        let bits = (first as usize) << 16 | (second.unwrap_or(0) as usize) << 8;
        encoded[last] = ALPHABET[bits >> 18 & 63];
        encoded[last + 1] = ALPHABET[bits >> 12 & 63];
        if second.is_some() {
            encoded[last + 2] = ALPHABET[bits >> 6 & 63];
        }
    }
}
