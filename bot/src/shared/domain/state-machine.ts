export function defineStateMachine<State extends string>(
  allowed: Record<State, readonly State[]>,
  terminal: readonly State[],
  label: string,
) {
  return {
    isTerminal: (state: State): boolean => terminal.includes(state),
    assertTransition(from: State, to: State): void {
      if (!allowed[from].includes(to))
        throw new Error(`invalid ${label} transition: ${from} -> ${to}`);
    },
  };
}
