import { setTimeout as wait } from "node:timers/promises";

// Keep feature-specific finalization, hooks and postconditions at the call site.
export async function* pollTransaction<Attempt, Resolution>(
  initial: Attempt,
  options: {
    deadline: number;
    intervalMs: number;
    resolve: (attempt: Attempt) => Promise<Resolution>;
    reload: (attempt: Attempt) => Attempt;
    shouldContinue?: () => boolean;
    inclusiveDeadline?: boolean;
  },
): AsyncGenerator<{ attempt: Attempt; resolution: Resolution }> {
  let attempt = initial;
  while (
    (options.inclusiveDeadline === false
      ? Date.now() < options.deadline
      : Date.now() <= options.deadline) &&
    (options.shouldContinue?.() ?? true)
  ) {
    yield { attempt, resolution: await options.resolve(attempt) };
    await wait(options.intervalMs);
    attempt = options.reload(attempt);
  }
}
