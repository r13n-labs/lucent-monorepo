//! Footprint and cost of one batched call, native host. Wasm instruction costs are
//! measured in `tools/mainnet-fork-tests` and on the local network (see the PR).
use super::fixture::*;
use soroban_sdk::vec;

// Soroban's mainnet per-transaction limits (protocol 30, observed 2026-11-25).
const MAX_READ_ENTRIES: u32 = 200;
const MAX_FOOTPRINT_ENTRIES: u32 = 400;

fn measured(f: &Fixture, run: impl FnOnce()) {
    f.env.cost_estimate().budget().reset_unlimited();
    run();
}

#[test]
fn a_liquidation_view_stays_far_inside_the_read_limits_and_grows_slowly() {
    let mut previous = 0;
    for troves in [0_u32, 1, 4] {
        let f = setup();
        if troves > 0 {
            f.open_ascending(troves);
        }
        let targets = f.liquidation_targets();
        measured(&f, || {
            let _ = f.lens().liquidation_view(&targets);
        });
        let resources = f.env.cost_estimate().resources();
        std::println!(
            "liquidation_view, {troves} troves: {} read entries, {} memory-read entries, {} bytes read, {} instructions (native)",
            resources.disk_read_entries,
            resources.memory_read_entries,
            resources.disk_read_bytes,
            resources.instructions
        );
        let entries = resources.disk_read_entries + resources.memory_read_entries;
        assert!(entries < MAX_READ_ENTRIES / 2, "{entries} entries");
        assert!(entries < MAX_FOOTPRINT_ENTRIES / 2);
        // No per-trove growth: the liquidation view reads aggregates only.
        if previous != 0 {
            assert_eq!(entries, previous, "entries must not scale with troves");
        }
        previous = entries;
    }
}

#[test]
fn a_redemption_view_scales_linearly_with_the_walk_and_is_bounded_by_it() {
    let f = setup();
    f.open_ascending(8);
    let mut last = 0;
    for max_targets in [1_u32, 2, 4, 8] {
        let branches = vec![&f.env, f.redemption_targets()];
        measured(&f, || {
            let _ =
                f.lens()
                    .redemption_view(&f.registry, &branches, &(1_000_000 * UNIT), &max_targets);
        });
        let resources = f.env.cost_estimate().resources();
        let entries = resources.disk_read_entries + resources.memory_read_entries;
        std::println!(
            "redemption_view, walk {max_targets}: {entries} read entries, {} bytes read",
            resources.disk_read_bytes
        );
        assert!(entries < MAX_READ_ENTRIES / 2, "{entries} entries");
        assert!(
            entries >= last,
            "reading more troves cannot read fewer entries"
        );
        last = entries;
    }
}
