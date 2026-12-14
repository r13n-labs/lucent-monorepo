import { createTroveSnapshot } from "../../shared/domain/precision.js";
import type { NormalizedBranch } from "../config/types.js";
import { nearLiquidationTroves } from "../domain/candidate-engine.js";
import type { LucentReader } from "../ports/lucent-reader.js";
import type { StateStore } from "../ports/state-store.js";
import type { ExecutionStatusProvider } from "./liquidation-worker.js";

export interface BranchRestarter {
  restartBranch(branchId: string): Promise<boolean>;
}

export type CommandResult = {
  text: string;
  branchChoices?: string[];
  pendingCommand?: string;
};

type ParsedCommand = {
  name: string;
  args: string[];
};

function parseCommand(text: string): ParsedCommand | null {
  const tokens = text.trim().split(/\s+/);
  const first = tokens.shift();
  if (!first?.startsWith("/")) return null;
  return { name: first.slice(1).split("@", 1)[0]?.toLowerCase() ?? "", args: tokens };
}

function bigintText(value: bigint | null): string {
  return value === null ? "unavailable" : value.toString();
}

export class OperatorCommandService {
  readonly #branches: Map<string, NormalizedBranch>;
  readonly #admins: Set<string>;

  constructor(
    branches: readonly NormalizedBranch[],
    adminChatIds: readonly string[],
    private readonly reader: LucentReader,
    private readonly store: StateStore,
    private readonly restarter: BranchRestarter,
    private readonly warningRatioBps: bigint,
    private readonly execution: ExecutionStatusProvider | null = null,
  ) {
    this.#branches = new Map(branches.map((branch) => [branch.id, branch]));
    this.#admins = new Set(adminChatIds);
  }

  async handle(chatId: string, text: string): Promise<CommandResult> {
    const command = parseCommand(text);
    if (!command) return { text: "Send /status to inspect the liquidation bot." };
    if (!["trove", "troves", "price", "restart", "status", "help"].includes(command.name)) {
      return { text: "Unknown command. Use /help for available commands." };
    }
    if (command.name === "help") {
      return {
        text: [
          "/trove ID — refresh one trove",
          "/trove — closest troves",
          "/troves — branch counts",
          "/price — price and MCR",
          "/status — readiness and event checkpoint",
          "/restart — restart a branch (admin only)",
        ].join("\n"),
      };
    }
    if (command.name === "restart" && !this.#admins.has(chatId)) {
      return { text: "This chat is not authorized to restart workers." };
    }

    const selected = this.#selectBranch(command);
    if (selected.result) return selected.result;
    const branch = selected.branch;
    if (!branch) return { text: "No configured Lucent branch is available." };

    switch (command.name) {
      case "trove":
        return this.#trove(branch, selected.args);
      case "troves":
        return this.#troves(branch);
      case "price":
        return this.#price(branch);
      case "status":
        return this.#status(branch);
      case "restart":
        return (await this.restarter.restartBranch(branch.id))
          ? { text: `[${branch.id}] restart accepted` }
          : { text: `[${branch.id}] worker was not found` };
      default:
        return { text: "Unknown command." };
    }
  }

  #selectBranch(command: ParsedCommand): {
    branch: NormalizedBranch | null;
    args: string[];
    result?: CommandResult;
  } {
    const args = [...command.args];
    const explicit = args[0] ? this.#branches.get(args[0]) : undefined;
    if (explicit) {
      args.shift();
      return { branch: explicit, args };
    }
    if (this.#branches.size === 1) {
      return { branch: [...this.#branches.values()][0] ?? null, args };
    }
    return {
      branch: null,
      args,
      result: {
        text: "Select a Lucent branch:",
        branchChoices: [...this.#branches.keys()],
        pendingCommand: `/${command.name}${args.length ? ` ${args.join(" ")}` : ""}`,
      },
    };
  }

  async #trove(branch: NormalizedBranch, args: string[]): Promise<CommandResult> {
    if (args.length === 0) {
      const effectivePrice = this.store.getBranchState(branch.id)?.effectivePrice ?? 0n;
      const closest = this.store
        .listTroves(branch.id)
        .filter((trove) => trove.liquidationPrice !== null && trove.entireDebt > 0n)
        .sort((left, right) => {
          const leftPrice = left.liquidationPrice ?? 0n;
          const rightPrice = right.liquidationPrice ?? 0n;
          const leftDistance =
            leftPrice > effectivePrice ? leftPrice - effectivePrice : effectivePrice - leftPrice;
          const rightDistance =
            rightPrice > effectivePrice ? rightPrice - effectivePrice : effectivePrice - rightPrice;
          return leftDistance < rightDistance
            ? -1
            : leftDistance > rightDistance
              ? 1
              : left.id - right.id;
        })
        .slice(0, 10);
      if (closest.length === 0) return { text: `[${branch.id}] no open troves near liquidation` };
      return {
        text: [
          `[${branch.id}] closest troves`,
          ...closest.map(
            (trove) =>
              `#${trove.id} status=${trove.status} ratio=${bigintText(trove.collateralRatio)} liquidation_price=${bigintText(trove.liquidationPrice)}`,
          ),
        ].join("\n"),
      };
    }
    const id = Number(args[0]);
    if (!Number.isInteger(id) || id < 0 || id > 0xffff_ffff) {
      return { text: "Trove ID must be a u32." };
    }
    const [trove, policy] = await Promise.all([
      this.reader.readLatestTrove(branch, id),
      this.reader.readBranchPolicy(branch),
    ]);
    const snapshot = createTroveSnapshot({
      branchId: branch.id,
      trove,
      price: policy.effectivePrice,
      minimumCollateralRatio: policy.risk.minimumCollateralRatio,
      warningRatioBps: this.warningRatioBps,
      sourceLedger: policy.ledger,
    });
    return {
      text:
        `[${branch.id}] trove #${snapshot.id}\n` +
        `status=${snapshot.status}\ncollateral=${snapshot.entireCollateral}\n` +
        `debt=${snapshot.entireDebt}\nratio=${bigintText(snapshot.collateralRatio)}\n` +
        `liquidation_price=${bigintText(snapshot.liquidationPrice)}\n` +
        `liquidatable=${snapshot.liquidatable}`,
    };
  }

  #troves(branch: NormalizedBranch): CommandResult {
    const troves = this.store.listTroves(branch.id);
    const counts = new Map<string, number>();
    for (const trove of troves) counts.set(trove.status, (counts.get(trove.status) ?? 0) + 1);
    const close = nearLiquidationTroves(troves)
      .slice(0, 10)
      .map((trove) => trove.id);
    return {
      text:
        `[${branch.id}] total=${troves.length} active=${counts.get("Active") ?? 0} ` +
        `zombie=${counts.get("Zombie") ?? 0} liquidatable=${troves.filter((trove) => trove.liquidatable).length}\n` +
        `closest=${close.length ? close.join(",") : "none"}`,
    };
  }

  #price(branch: NormalizedBranch): CommandResult {
    const state = this.store.getBranchState(branch.id);
    return {
      text:
        `[${branch.id}] price=${bigintText(state?.effectivePrice ?? null)} ` +
        `MCR=${bigintText(state?.minimumCollateralRatio ?? null)} ` +
        `ledger=${bigintText(state?.latestLedger ?? null)}`,
    };
  }

  #status(branch: NormalizedBranch): CommandResult {
    const state = this.store.getBranchState(branch.id);
    if (!state) return { text: `[${branch.id}] no state` };
    const lag =
      state.latestLedger !== null &&
      state.eventLedger !== null &&
      state.latestLedger > state.eventLedger
        ? state.latestLedger - state.eventLedger
        : 0n;
    const execution = this.execution?.status();
    return {
      text:
        `[${branch.id}] ready=${state.ready} compatibility=${state.compatibility}\n` +
        `ledger=${bigintText(state.latestLedger)} event_ledger=${bigintText(state.eventLedger)} lag=${lag}\n` +
        `active=${bigintText(state.activeCount)} unresolved=${execution?.unresolvedAttempts ?? this.store.listActiveLiquidationAttempts().length}\n` +
        `signer_balance_stroops=${bigintText(execution?.signerBalance ?? null)} lease_held=${execution?.leaseHeld ?? false}\n` +
        `shutdown=${state.shutdown ?? "unknown"} blocked=${state.executionBlockedReason ?? state.compatibilityBlockReason ?? "none"}\n` +
        `error=${state.lastError ?? "none"}`,
    };
  }
}
