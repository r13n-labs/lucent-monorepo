//! The card: the landing page's sunrise over a curved planet with a glowing
//! blue rim, aurora curtains, a lens flare and gold city lights, above the
//! trove's collateral, debt, rate and owner.
//!
//! The sun always rises at the centre and follows the app's risk band: a full
//! golden sunrise when safe, a lower amber sun when moderate (or below minimum
//! debt), a red sun barely above the horizon near liquidation. The network and
//! trove id seed the stars, aurora, clouds, cities and an occasional meteor,
//! so each card has its own sky.
//!
//! The document is SVG elements only, with no embedded fonts or images: text
//! uses one font stack (Geist where installed, else the platform UI font) and
//! the Lucent mark is drawn as paths. Stars and city lights sharing a colour,
//! size and opacity are one `<path>` of round-capped zero-length strokes, and
//! blurred shapes share their filter through a group, which keeps the document
//! small. `golden_cards_are_stable` pins the output.

use crate::card::Card;
use crate::fixed::{div, int, mul, pow_six_fifths, ratio, sin_cos, sqrt, Fx, Rng, ONE};
use alloc::vec::Vec;

use crate::text::{tenths, Sink};

const PANEL: i128 = 536;
const HALF_PANEL: i128 = PANEL / 2;
const PLANET_R: i128 = 400;
const PLANET_CY: i128 = 742;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Sky {
    Sunrise,
    Amber,
    Red,
}

/// Colours, sun height (relative to the horizon) and the preset's opacities,
/// printed as the original renderer rounded them.
struct Style {
    halo: &'static str,
    core: &'static str,
    lift: i128,
    column: &'static str,
    glow: &'static str,
    wash: &'static str,
    flare: &'static str,
    flare_core: &'static str,
    ray: &'static str,
}

const fn style(sky: Sky) -> Style {
    match sky {
        Sky::Sunrise => Style {
            halo: "#ffc785",
            core: "#fff6e6",
            lift: -10,
            column: "0.3",
            glow: "1",
            wash: "0.2",
            flare: "0.9",
            flare_core: "0.6",
            ray: "0.3",
        },
        Sky::Amber => Style {
            halo: "#ffa03a",
            core: "#ffe6bd",
            lift: 6,
            column: "0.3",
            glow: "0.9",
            wash: "0.2",
            flare: "0.8",
            flare_core: "0.5",
            ray: "0.3",
        },
        Sky::Red => Style {
            halo: "#ff5446",
            core: "#ffd6cf",
            lift: 18,
            column: "0.2",
            glow: "0.8",
            wash: "0.2",
            flare: "0.7",
            flare_core: "0.4",
            ray: "0.2",
        },
    }
}

/// Aurora shading: the landing blue, sometimes leaning teal or periwinkle.
const AURORA_HUES: [&str; 5] = ["#2f7fe0", "#2f7fe0", "#3070f0", "#2a9ad8", "#5470f0"];

const UI_FONT: &str =
    "Geist, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif";

/// The Lucent mark: a rounded four-point star drawn as a glass tube, a bright
/// rim around a darker core with a specular streak.
const MARK: &str = "<symbol id=\"mark\" viewBox=\"0 0 160 160\">\
<linearGradient id=\"mk-rim\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0\" stop-color=\"#f2f8ff\"/><stop offset=\"0.5\" stop-color=\"#7ea9e6\"/><stop offset=\"1\" stop-color=\"#e6f1ff\"/></linearGradient>\
<linearGradient id=\"mk-core\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0\" stop-color=\"#b9d3f5\"/><stop offset=\"0.45\" stop-color=\"#4f74b3\"/><stop offset=\"0.6\" stop-color=\"#2f4c86\"/><stop offset=\"1\" stop-color=\"#a9c6ee\"/></linearGradient>\
<linearGradient id=\"mk-hi\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0\" stop-color=\"#fff\"/><stop offset=\"0.4\" stop-color=\"#fff\" stop-opacity=\"0\"/><stop offset=\"0.75\" stop-color=\"#fff\" stop-opacity=\"0\"/><stop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0.9\"/></linearGradient>\
<defs><path id=\"mk\" d=\"M80 13C84 13 86 18 88 26C94 52 108 66 134 72C142 74 147 76 147 80C147 84 142 86 134 88C108 94 94 108 88 134C86 142 84 147 80 147C76 147 74 142 72 134C66 108 52 94 26 88C18 86 13 84 13 80C13 76 18 74 26 72C52 66 66 52 72 26C74 18 76 13 80 13Z\"/></defs>\
<g fill=\"none\" stroke-linejoin=\"round\"><use href=\"#mk\" stroke=\"url(#mk-rim)\" stroke-width=\"14\"/><use href=\"#mk\" stroke=\"url(#mk-core)\" stroke-width=\"8\"/><use href=\"#mk\" stroke=\"url(#mk-hi)\" stroke-width=\"3\"/></g></symbol>";

/// Dot colours, stroke widths (twice the radius) and opacity levels.
const DOT_COLOURS: [&str; 3] = ["#cfe0ff", "#ffbd6a", "#ffe1a6"];
const STAR: u8 = 0;
const WARM_CITY: u8 = 1;
const PALE_CITY: u8 = 2;
const DOT_WIDTHS: [&str; 3] = ["1", "1.8", "2.4"];
const DOT_OPACITIES: [&str; 8] = ["0", "0.15", "0.3", "0.45", "0.6", "0.75", "0.9", "1"];

/// Stars or city lights, grouped by colour, size and opacity so each group
/// is one `<path>` of round-capped zero-length strokes in relative moves.
struct Dots(Vec<(u8, i64, i64)>);

impl Dots {
    fn new() -> Self {
        Dots(Vec::new())
    }

    /// Radius snaps to three sizes and opacity to steps of 0.15.
    fn add(&mut self, colour: u8, x: Fx, y: Fx, radius: Fx, opacity: Fx) {
        let size = if radius < ratio(75, 100) {
            0
        } else if radius < ratio(105, 100) {
            1
        } else {
            2
        };
        let level = (div(opacity + ratio(75, 1000), ratio(15, 100)) / ONE).clamp(1, 7) as u8;
        self.0
            .push((colour << 5 | size << 3 | level, tenths(x), tenths(y)));
    }

    fn write(mut self, out: &mut Vec<u8>) {
        // Stable, so dots keep their drawing order within a group.
        self.0.sort_by_key(|dot| dot.0);
        out.put(b"<g fill=\"none\" stroke-linecap=\"round\">");
        let mut group = None;
        let (mut last_x, mut last_y) = (0, 0);
        for (key, x, y) in self.0 {
            if group == Some(key) {
                out.put(b"m");
                out.tenths(x - last_x);
                out.put(b" ");
                out.tenths(y - last_y);
            } else {
                if group.is_some() {
                    out.put(b"\"/>");
                }
                put_all(
                    out,
                    &[
                        "<path stroke=\"",
                        DOT_COLOURS[(key >> 5) as usize],
                        "\" stroke-width=\"",
                        DOT_WIDTHS[(key >> 3 & 3) as usize],
                        "\" opacity=\"",
                        DOT_OPACITIES[(key & 7) as usize],
                        "\" d=\"M",
                    ],
                );
                out.tenths(x);
                out.put(b" ");
                out.tenths(y);
                group = Some(key);
            }
            out.put(b"h0");
            (last_x, last_y) = (x, y);
        }
        if group.is_some() {
            out.put(b"\"/>");
        }
        out.put(b"</g>");
    }
}

/// Height of the planet's surface at `x`, in panel coordinates.
fn horizon_at(x: Fx) -> Fx {
    let dx = (x - int(HALF_PANEL)).abs().min(int(PLANET_R - 1));
    int(PLANET_CY) - sqrt(int(PLANET_R * PLANET_R) - mul(dx, dx))
}

fn put_all(out: &mut Vec<u8>, parts: &[&str]) {
    for part in parts {
        out.put(part.as_bytes());
    }
}

fn mark_at(out: &mut Vec<u8>, x: i128, y: i128, size: i128) {
    out.put(b"<use href=\"#mark\" x=\"");
    out.uint((x - size / 2) as u64);
    out.put(b"\" y=\"");
    out.uint((y - size / 2) as u64);
    out.put(b"\" width=\"");
    out.uint(size as u64);
    out.put(b"\" height=\"");
    out.uint(size as u64);
    out.put(b"\"/>");
}

fn circle(out: &mut Vec<u8>, x: Fx, y: Fx) {
    out.put(b"<circle cx=\"");
    out.coord(x);
    out.put(b"\" cy=\"");
    out.coord(y);
    out.put(b"\" r=\"");
}

fn heavens(out: &mut Vec<u8>, random: &mut Rng, sun_x: Fx) {
    let hue = AURORA_HUES[random.index(AURORA_HUES.len() as u64)];
    put_all(
        out,
        &[
            "<linearGradient id=\"curtain\" x1=\"0\" y1=\"1\" x2=\"0\" y2=\"0\"><stop offset=\"0\" stop-color=\"",
            hue,
            "\"/><stop offset=\"0.45\" stop-color=\"",
            hue,
            "\" stop-opacity=\"0.45\"/><stop offset=\"1\" stop-color=\"",
            hue,
            "\" stop-opacity=\"0\"/></linearGradient>",
            "<rect width=\"536\" height=\"536\" fill=\"url(#sky)\"/>",
            "<rect width=\"536\" height=\"536\" fill=\"url(#stage)\"/>",
        ],
    );
    let mut stars = Dots::new();
    for _ in 0..120 {
        let x = mul(random.unit(), int(PANEL));
        let y = mul(random.unit(), horizon_at(x) - int(8));
        let radius = ratio(45, 100) + mul(random.unit(), ratio(8, 10));
        let opacity = ratio(12, 100) + mul(random.unit(), ratio(5, 10));
        stars.add(STAR, x, y, radius, opacity);
    }
    stars.write(out);
    // Aurora curtains rising from the rim: tallest toward the edges, parting
    // around the sun.
    out.put(b"<g fill=\"url(#curtain)\" filter=\"url(#blur-l)\">");
    for _ in 0..40 {
        let x = int(-20) + mul(random.unit(), int(PANEL + 40));
        let distance = div((x - sun_x).abs(), int(HALF_PANEL));
        if distance < ratio(14, 100) {
            continue;
        }
        let width = int(14) + mul(random.unit(), int(36));
        let height = mul(
            int(70) + mul(random.unit(), int(150)),
            ratio(7, 10) + mul(distance, ratio(8, 10)),
        );
        let base = horizon_at(x) + int(8);
        let opacity = mul(
            ratio(3, 10) + mul(random.unit(), ratio(45, 100)),
            (ratio(45, 100) + distance).min(ONE),
        );
        out.put(b"<rect x=\"");
        out.coord(x - width / 2);
        out.put(b"\" y=\"");
        out.coord(base - height);
        out.put(b"\" width=\"");
        out.coord(width);
        out.put(b"\" height=\"");
        out.coord(height);
        out.put(b"\" rx=\"");
        out.coord(width / 2);
        out.put(b"\" opacity=\"");
        out.fixed2(opacity);
        out.put(b"\"/>");
    }
    // Fine filaments give the curtains their streaked, rising texture.
    out.put(b"</g><g fill=\"url(#curtain)\" filter=\"url(#blur-s)\">");
    for _ in 0..46 {
        let x = mul(random.unit(), int(PANEL));
        let distance = div((x - sun_x).abs(), int(HALF_PANEL));
        if distance < ratio(18, 100) {
            continue;
        }
        let height = mul(
            int(40) + mul(random.unit(), int(140)),
            ratio(6, 10) + distance,
        );
        let base = horizon_at(x) + int(4);
        out.put(b"<rect x=\"");
        out.coord(x);
        out.put(b"\" y=\"");
        out.coord(base - height);
        out.put(b"\" width=\"");
        out.coord(ratio(15, 10) + mul(random.unit(), int(3)));
        out.put(b"\" height=\"");
        out.coord(height);
        out.put(b"\" opacity=\"");
        out.fixed2(ratio(2, 10) + mul(random.unit(), ratio(35, 100)));
        out.put(b"\"/>");
    }
    out.put(b"</g>");
    // An occasional meteor.
    if random.below(1 << 31) {
        let x = int(60) + mul(random.unit(), int(PANEL - 120));
        let y = int(40) + mul(random.unit(), int(110));
        let length = int(50) + mul(random.unit(), int(60));
        let right = !random.below(1 << 31);
        out.put(b"<line x1=\"");
        out.coord(x);
        out.put(b"\" y1=\"");
        out.coord(y);
        out.put(b"\" x2=\"");
        out.coord(if right { x + length } else { x - length });
        out.put(b"\" y2=\"");
        out.coord(y - mul(length, ratio(35, 100)));
        out.put(if right {
            b"\" stroke=\"url(#meteorR)\" stroke-width=\"1.4\" stroke-linecap=\"round\"/>"
        } else {
            b"\" stroke=\"url(#meteorL)\" stroke-width=\"1.4\" stroke-linecap=\"round\"/>"
        });
    }
}

/// Light behind the planet: the soft column above the sun and its halo.
fn sun_behind(out: &mut Vec<u8>, sun_x: Fx, sun_y: Fx, style: &Style) {
    out.put(b"<rect x=\"");
    out.coord(sun_x - int(60));
    out.put(b"\" y=\"-20\" width=\"120\" height=\"");
    out.coord(sun_y + int(20));
    put_all(
        out,
        &[
            "\" rx=\"60\" fill=\"url(#column)\" opacity=\"",
            style.column,
            "\" filter=\"url(#blur-xl)\"/>",
        ],
    );
    circle(out, sun_x, sun_y);
    put_all(
        out,
        &["230\" fill=\"url(#halo)\" opacity=\"", style.glow, "\"/>"],
    );
}

fn planet(out: &mut Vec<u8>, random: &mut Rng, sun_x: Fx, style: &Style) {
    out.put(b"<circle cx=\"268\" cy=\"742\" r=\"400\" fill=\"url(#planet)\"/><g clip-path=\"url(#ground)\">");
    // Cloud texture.
    out.put(b"<g fill=\"#22344d\" filter=\"url(#blur-m)\">");
    for _ in 0..30 {
        let x = mul(random.unit(), int(PANEL));
        let y = horizon_at(x) + int(10) + mul(random.unit(), int(200));
        out.put(b"<ellipse cx=\"");
        out.coord(x);
        out.put(b"\" cy=\"");
        out.coord(y);
        out.put(b"\" rx=\"");
        out.coord(int(18) + mul(random.unit(), int(46)));
        out.put(b"\" ry=\"");
        out.coord(int(4) + mul(random.unit(), int(9)));
        out.put(b"\" opacity=\"");
        out.fixed2(ratio(18, 100) + mul(random.unit(), ratio(22, 100)));
        out.put(b"\"/>");
    }
    out.put(b"</g>");
    // City lights: settlements strung along gentle bands.
    let mut cities = Dots::new();
    for _ in 0..26 {
        let cx = int(10) + mul(random.unit(), int(PANEL - 20));
        let cy = horizon_at(cx) + int(12) + mul(pow_six_fifths(random.unit()), int(190));
        let (sin, cos) = sin_cos(mul(random.unit() - ONE / 2, ratio(9, 10)));
        let count = 12 + random.index(22);
        for _ in 0..count {
            let along = mul(random.unit() - ONE / 2, int(60));
            let across = mul(random.unit() - ONE / 2, int(9));
            let x = cx + mul(along, cos) - mul(across, sin);
            let y = cy + mul(along, sin) + mul(across, cos);
            if y < horizon_at(x) + int(5) {
                continue;
            }
            let colour = if random.below(3 << 30) {
                WARM_CITY
            } else {
                PALE_CITY
            };
            let radius = ratio(35, 100) + mul(random.unit(), ratio(55, 100));
            let opacity = ratio(45, 100) + mul(random.unit(), ratio(55, 100));
            cities.add(colour, x, y, radius, opacity);
        }
    }
    cities.write(out);
    // Sunlight washing onto the surface beneath the sun.
    out.put(b"<ellipse cx=\"");
    out.coord(sun_x);
    out.put(b"\" cy=\"");
    out.coord(horizon_at(sun_x) + int(18));
    put_all(
        out,
        &[
            "\" rx=\"110\" ry=\"34\" fill=\"",
            style.core,
            "\" opacity=\"",
            style.wash,
            "\" filter=\"url(#blur-l)\"/>",
        ],
    );
    // Shade, then the atmosphere and the glowing blue rim.
    out.put(
        b"<rect width=\"536\" height=\"536\" fill=\"url(#shade)\"/></g>\
<circle cx=\"268\" cy=\"742\" r=\"400\" fill=\"none\" stroke=\"#1868b0\" stroke-width=\"44\" opacity=\"0.75\" filter=\"url(#blur-l)\"/>\
<circle cx=\"268\" cy=\"742\" r=\"400\" fill=\"none\" stroke=\"#3d9bff\" stroke-width=\"7\" opacity=\"0.7\" filter=\"url(#blur-s)\"/>\
<circle cx=\"268\" cy=\"742\" r=\"400\" fill=\"none\" stroke=\"#65caff\" stroke-width=\"2.2\"/>\
<circle cx=\"268\" cy=\"742\" r=\"400\" fill=\"none\" stroke=\"#dff2ff\" stroke-width=\"0.8\" opacity=\"0.8\"/>",
    );
}

/// The cresting sun and the landing page's lens flare.
fn sun_front(out: &mut Vec<u8>, sun_x: Fx, sun_y: Fx, style: &Style) {
    out.put(b"<g clip-path=\"url(#above)\">");
    circle(out, sun_x, sun_y);
    out.put(b"70\" fill=\"url(#core)\"/>");
    circle(out, sun_x, sun_y);
    put_all(
        out,
        &["34\" fill=\"", style.core, "\" filter=\"url(#blur-s)\"/>"],
    );
    circle(out, sun_x, sun_y);
    out.put(b"30\" fill=\"#ffffff\"/></g>");
    let flare_y = horizon_at(sun_x) - int(4);
    out.put(b"<ellipse cx=\"");
    out.coord(sun_x);
    out.put(b"\" cy=\"");
    out.coord(flare_y);
    put_all(
        out,
        &[
            "\" rx=\"260\" ry=\"2\" fill=\"",
            style.halo,
            "\" opacity=\"",
            style.flare,
            "\" filter=\"url(#blur-s)\"/><ellipse cx=\"",
        ],
    );
    out.coord(sun_x);
    out.put(b"\" cy=\"");
    out.coord(flare_y);
    put_all(
        out,
        &[
            "\" rx=\"130\" ry=\"6\" fill=\"",
            style.core,
            "\" opacity=\"",
            style.flare_core,
            "\" filter=\"url(#blur-m)\"/><ellipse cx=\"",
        ],
    );
    out.coord(sun_x);
    out.put(b"\" cy=\"");
    out.coord(sun_y - int(24));
    put_all(
        out,
        &[
            "\" rx=\"1.4\" ry=\"70\" fill=\"#ffffff\" opacity=\"",
            style.ray,
            "\" filter=\"url(#blur-s)\"/>",
        ],
    );
}

fn illustration(out: &mut Vec<u8>, card: &Card) {
    let mut id = [0u8; 10];
    let id = card.id_digits(&mut id);
    let mut random = Rng::new(&[b"lucent:", card.network.as_bytes(), b":", id]);
    let style = style(card.sky());
    // The sun always rises at the centre. The draw that used to offset it is
    // kept so each trove's sky is seeded as before.
    let _ = random.unit();
    let sun_x = int(HALF_PANEL);
    let sun_y = horizon_at(sun_x) + int(style.lift);
    out.put(b"<g transform=\"translate(32 104)\" clip-path=\"url(#panel)\"><defs>\
<clipPath id=\"above\"><path clip-rule=\"evenodd\" d=\"M0 0 H536 V536 H0 Z M-132 742 a400 400 0 1 0 800 0 a400 400 0 1 0 -800 0 Z\"/></clipPath>\
<clipPath id=\"ground\"><circle cx=\"268\" cy=\"742\" r=\"400\"/></clipPath>\
<radialGradient id=\"stage\" gradientUnits=\"userSpaceOnUse\" cx=\"");
    out.coord(sun_x);
    out.put(b"\" cy=\"");
    out.coord(horizon_at(sun_x));
    let (halo, core) = (style.halo, style.core);
    put_all(
        out,
        &[
            "\" r=\"330\"><stop offset=\"0\" stop-color=\"#164066\" stop-opacity=\"0.95\"/><stop offset=\"1\" stop-color=\"#164066\" stop-opacity=\"0\"/></radialGradient>",
            "<radialGradient id=\"halo\"><stop offset=\"0\" stop-color=\"", halo,
            "\" stop-opacity=\"0.55\"/><stop offset=\"0.22\" stop-color=\"", halo,
            "\" stop-opacity=\"0.2\"/><stop offset=\"1\" stop-color=\"", halo,
            "\" stop-opacity=\"0\"/></radialGradient>",
            "<radialGradient id=\"core\"><stop offset=\"0.35\" stop-color=\"#ffffff\" stop-opacity=\"0.95\"/><stop offset=\"0.6\" stop-color=\"", core,
            "\" stop-opacity=\"0.45\"/><stop offset=\"1\" stop-color=\"", halo,
            "\" stop-opacity=\"0\"/></radialGradient>",
            "<linearGradient id=\"column\" x1=\"0\" y1=\"1\" x2=\"0\" y2=\"0\"><stop offset=\"0\" stop-color=\"", halo,
            "\"/><stop offset=\"1\" stop-color=\"", halo,
            "\" stop-opacity=\"0\"/></linearGradient>",
            "<linearGradient id=\"meteorR\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"0\"><stop offset=\"0\" stop-color=\"#ffffff\"/><stop offset=\"1\" stop-color=\"#ffffff\" stop-opacity=\"0\"/></linearGradient>",
            "<linearGradient id=\"meteorL\" x1=\"1\" y1=\"0\" x2=\"0\" y2=\"0\"><stop offset=\"0\" stop-color=\"#ffffff\"/><stop offset=\"1\" stop-color=\"#ffffff\" stop-opacity=\"0\"/></linearGradient>",
            "</defs>",
        ],
    );
    heavens(out, &mut random, sun_x);
    sun_behind(out, sun_x, sun_y, &style);
    planet(out, &mut random, sun_x, &style);
    sun_front(out, sun_x, sun_y, &style);
    out.put(b"</g><rect x=\"32.5\" y=\"104.5\" width=\"535\" height=\"535\" rx=\"22\" fill=\"none\" stroke=\"#ffffff\" stroke-opacity=\"0.1\"/>");
}

const ICON_RING: &[u8] = b"\" r=\"19\" fill=\"#0b1830\" stroke=\"#65caff\" stroke-opacity=\"0.45\" stroke-width=\"1.4\"/>";

fn row(out: &mut Vec<u8>, y: u64, label: &str, value: impl FnOnce(&mut Vec<u8>)) {
    out.put(b"<text x=\"32\" y=\"");
    out.uint(y);
    put_all(
        out,
        &[
            "\" font-size=\"25\" font-weight=\"500\" fill=\"#a6b5cc\">",
            label,
            "</text><text x=\"512\" y=\"",
        ],
    );
    out.uint(y + 2);
    out.put(b"\" text-anchor=\"end\" font-size=\"40\" font-weight=\"500\" letter-spacing=\"-0.8\" fill=\"#f3f6ff\">");
    value(out);
    out.put(b"</text>");
}

/// The complete SVG document.
pub fn svg(out: &mut Vec<u8>, card: &Card) {
    out.put(b"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"600\" height=\"960\" viewBox=\"0 0 600 960\" role=\"img\" aria-label=\"Lucent XLM Trove #");
    out.uint(card.id as u64);
    put_all(
        out,
        &[
            "\">\n<style>text{font-family:",
            UI_FONT,
            "}</style>\n<defs>\n",
            MARK,
        ],
    );
    out.put(b"
<clipPath id=\"panel\"><rect width=\"536\" height=\"536\" rx=\"22\"/></clipPath>
<linearGradient id=\"card\" x1=\"0\" y1=\"0\" x2=\"0\" y2=\"1\"><stop offset=\"0\" stop-color=\"#070d1d\"/><stop offset=\"1\" stop-color=\"#030713\"/></linearGradient>
<linearGradient id=\"sky\" x1=\"0\" y1=\"0\" x2=\"0\" y2=\"1\"><stop offset=\"0\" stop-color=\"#02050e\"/><stop offset=\"0.55\" stop-color=\"#050c1d\"/><stop offset=\"0.75\" stop-color=\"#081631\"/></linearGradient>
<linearGradient id=\"planet\" gradientUnits=\"userSpaceOnUse\" x1=\"0\" y1=\"342\" x2=\"0\" y2=\"536\"><stop offset=\"0\" stop-color=\"#11223a\"/><stop offset=\"0.35\" stop-color=\"#0a1626\"/><stop offset=\"1\" stop-color=\"#04080f\"/></linearGradient>
<linearGradient id=\"shade\" gradientUnits=\"userSpaceOnUse\" x1=\"0\" y1=\"342\" x2=\"0\" y2=\"536\"><stop offset=\"0\" stop-color=\"#000\" stop-opacity=\"0\"/><stop offset=\"1\" stop-color=\"#000\" stop-opacity=\"0.55\"/></linearGradient>
<filter id=\"blur-s\" x=\"-50%\" y=\"-50%\" width=\"200%\" height=\"200%\"><feGaussianBlur stdDeviation=\"2\"/></filter>
<filter id=\"blur-m\" x=\"-50%\" y=\"-50%\" width=\"200%\" height=\"200%\"><feGaussianBlur stdDeviation=\"6\"/></filter>
<filter id=\"blur-l\" x=\"-50%\" y=\"-50%\" width=\"200%\" height=\"200%\"><feGaussianBlur stdDeviation=\"16\"/></filter>
<filter id=\"blur-xl\" x=\"-50%\" y=\"-50%\" width=\"200%\" height=\"200%\"><feGaussianBlur stdDeviation=\"30\"/></filter>
</defs>
<rect width=\"600\" height=\"960\" rx=\"28\" fill=\"url(#card)\"/>
<rect x=\"0.75\" y=\"0.75\" width=\"598.5\" height=\"958.5\" rx=\"27.5\" fill=\"none\" stroke=\"#ffffff\" stroke-opacity=\"0.09\" stroke-width=\"1.5\"/>
");
    mark_at(out, 49, 55, 40);
    put_all(
        out,
        &[
            "\n<text x=\"80\" y=\"66\" font-size=\"27\" font-weight=\"500\" letter-spacing=\"-0.3\" fill=\"#f3f6ff\">",
            card.status_label(),
            "</text>\n<text x=\"568\" y=\"66\" text-anchor=\"end\" font-size=\"27\" font-weight=\"500\" letter-spacing=\"-0.3\" fill=\"#f3f6ff\">Trove #",
        ],
    );
    out.uint(card.id as u64);
    out.put(b"</text>\n");
    illustration(out, card);
    out.put(b"\n");
    row(out, 718, "Collateral", |out| card.collateral(out));
    out.put(b"<circle cx=\"549\" cy=\"706");
    out.put(ICON_RING);
    out.put(b"<circle cx=\"549\" cy=\"706\" r=\"6.5\" fill=\"none\" stroke=\"#f3f6ff\" stroke-width=\"2.1\"/><ellipse cx=\"549\" cy=\"706\" rx=\"12.5\" ry=\"4.3\" fill=\"none\" stroke=\"#f3f6ff\" stroke-width=\"2.1\" transform=\"rotate(-28 549 706)\"/>\n");
    row(out, 782, "Debt", |out| card.debt(out));
    out.put(b"<circle cx=\"549\" cy=\"770");
    out.put(ICON_RING);
    mark_at(out, 549, 770, 30);
    out.put(b"\n");
    row(out, 846, "Interest Rate", |out| card.interest_rate(out));
    out.put(b"<text x=\"549\" y=\"848\" text-anchor=\"middle\" font-size=\"34\" font-weight=\"500\" fill=\"#f3f6ff\">%</text>
<line x1=\"32\" y1=\"882\" x2=\"568\" y2=\"882\" stroke=\"#ffffff\" stroke-opacity=\"0.08\"/>
<text x=\"32\" y=\"926\" font-size=\"25\" font-weight=\"500\" fill=\"#a6b5cc\">Owner</text>
<text x=\"568\" y=\"926\" text-anchor=\"end\" font-size=\"27\" font-weight=\"500\" fill=\"#f3f6ff\">");
    card.owner(out);
    out.put(b"</text>\n</svg>\n");
}
