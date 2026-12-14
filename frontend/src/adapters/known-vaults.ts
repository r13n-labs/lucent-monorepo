const storageKey = (network: string, address: string): string =>
  `lucent.knownVaults.${network}.${address}`;

function read(network: string, address: string): number[] {
  if (typeof window === "undefined") {
    return [];
  }
  try {
    const raw = window.localStorage.getItem(storageKey(network, address));
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0);
  } catch {
    return [];
  }
}

export function loadKnownVaults(network: string, address: string): number[] {
  return [...new Set(read(network, address))].sort((a, b) => a - b);
}

export function rememberVault(network: string, address: string, troveId: number): void {
  if (typeof window === "undefined" || !Number.isInteger(troveId) || troveId < 1) {
    return;
  }
  const next = [...new Set([...read(network, address), troveId])].sort((a, b) => a - b);
  window.localStorage.setItem(storageKey(network, address), JSON.stringify(next));
}

export function forgetVault(network: string, address: string, troveId: number): void {
  if (typeof window === "undefined") {
    return;
  }
  const next = read(network, address).filter((id) => id !== troveId);
  window.localStorage.setItem(storageKey(network, address), JSON.stringify(next));
}
