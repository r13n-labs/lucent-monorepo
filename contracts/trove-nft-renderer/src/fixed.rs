//! Integer-only math for the card art. Soroban Wasm has no floating point, so
//! geometry uses Q48 fixed point (`ONE = 2^48`) in `i128`. A random draw
//! `u32 / 2^32` is exact in Q48; transcendental helpers are accurate to a few
//! units in the last place, far below the 0.1px the card prints.
//!
//! Every operand is a card coordinate or a series term below 2^62, so products
//! stay far inside `i128`. Multiplication therefore wraps instead of using the
//! release profile's checked 128-bit multiply, which costs a long division per
//! call in Wasm, and series terms are divided in native `i64`.

pub type Fx = i128;

const SHIFT: u32 = 48;
pub const ONE: Fx = 1 << SHIFT;

pub const fn int(value: i128) -> Fx {
    value << SHIFT
}

/// `num / den` rounded to nearest; both positive.
pub const fn ratio(num: i128, den: i128) -> Fx {
    ((num << SHIFT) + den / 2) / den
}

pub fn mul(a: Fx, b: Fx) -> Fx {
    a.wrapping_mul(b).wrapping_add(ONE >> 1) >> SHIFT
}

/// `value / n` for a series term and a small positive `n`.
fn div_small(value: i128, n: i64) -> i128 {
    (value as i64 / n) as i128
}

pub fn div(a: Fx, b: Fx) -> Fx {
    (a << SHIFT) / b
}

/// Square root of a non-negative value.
pub fn sqrt(value: Fx) -> Fx {
    ((value as u128) << SHIFT).isqrt() as Fx
}

/// `(sin, cos)` by Taylor series; `|angle| < 1`.
pub fn sin_cos(angle: Fx) -> (Fx, Fx) {
    let square = mul(angle, angle);
    let (mut sin, mut cos, mut sin_term, mut cos_term) = (angle, ONE, angle, ONE);
    let mut n: i64 = 1;
    loop {
        cos_term = -div_small(mul(cos_term, square), (2 * n - 1) * (2 * n));
        sin_term = -div_small(mul(sin_term, square), (2 * n) * (2 * n + 1));
        if cos_term == 0 && sin_term == 0 {
            return (sin, cos);
        }
        cos += cos_term;
        sin += sin_term;
        n += 1;
    }
}

// The logarithm and exponential run at Q60 so `x^1.2` keeps Q48 accuracy.
const WIDE: u32 = 60;
const WIDE_ONE: i128 = 1 << WIDE;
const LN2: i128 = 799_144_290_325_165_979;

fn wide_mul(a: i128, b: i128) -> i128 {
    a.wrapping_mul(b).wrapping_add(WIDE_ONE >> 1) >> WIDE
}

/// `x^1.2` for `0 <= x < 1`, as `exp(1.2 ln x)`.
pub fn pow_six_fifths(x: Fx) -> Fx {
    if x <= 0 {
        return 0;
    }
    let wide = exp(ln(x << (WIDE - SHIFT)) * 6 / 5);
    (wide + (1 << (WIDE - SHIFT - 1))) >> (WIDE - SHIFT)
}

/// Natural log of `0 < x <= 1` (Q60): normalise to `m * 2^k` with `m` in
/// [1, 2), then `ln m = 2 atanh((m - 1) / (m + 1))`.
fn ln(x: i128) -> i128 {
    let (mut m, mut k) = (x, 0_i128);
    while m < WIDE_ONE {
        m <<= 1;
        k -= 1;
    }
    let s = ((m - WIDE_ONE) << WIDE) / (m + WIDE_ONE);
    let square = wide_mul(s, s);
    let (mut term, mut sum, mut n) = (s, 0, 1);
    while term != 0 {
        sum += div_small(term, n);
        term = wide_mul(term, square);
        n += 2;
    }
    2 * sum + k * LN2
}

/// `e^t` for `t <= 0` (Q60): `t = j ln 2 + f` with `f` in [0, ln 2).
fn exp(t: i128) -> i128 {
    let j = t.div_euclid(LN2);
    let f = t - j * LN2;
    let (mut term, mut sum, mut n) = (WIDE_ONE, WIDE_ONE, 1);
    loop {
        term = div_small(wide_mul(term, f), n);
        if term == 0 {
            break;
        }
        sum += term;
        n += 1;
    }
    sum >> (-j).clamp(0, 127) as u32
}

/// The card's deterministic stream: an FNV-1a seed driving mulberry32.
pub struct Rng(u32);

impl Rng {
    pub fn new(seed: &[&[u8]]) -> Self {
        let mut hash: u32 = 2_166_136_261;
        for &byte in seed.iter().flat_map(|part| part.iter()) {
            hash = (hash ^ byte as u32).wrapping_mul(16_777_619);
        }
        Self(hash)
    }

    pub fn next_u32(&mut self) -> u32 {
        self.0 = self.0.wrapping_add(0x6d2b_79f5);
        let s = self.0;
        let mut t = (s ^ (s >> 15)).wrapping_mul(1 | s);
        t = t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t)) ^ t;
        t ^ (t >> 14)
    }

    /// Uniform in [0, 1).
    pub fn unit(&mut self) -> Fx {
        (self.next_u32() as Fx) << (SHIFT - 32)
    }

    /// True with probability `numerator / 2^32`.
    pub fn below(&mut self, numerator: u64) -> bool {
        (self.next_u32() as u64) < numerator
    }

    /// Uniform integer in [0, n).
    pub fn index(&mut self, n: u64) -> usize {
        ((self.next_u32() as u64 * n) >> 32) as usize
    }
}
