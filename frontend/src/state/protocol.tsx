import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import type { BranchSnapshot, WalletSnapshot } from "@/adapters/query.ts";
import { fetchBranchSnapshot, fetchWalletSnapshot } from "@/adapters/query.ts";
import { restoreAgentMode, startAgentMode, stopAgentMode } from "@/adapters/agent-mode.ts";
import { isAgentModeAllowed } from "@/adapters/agent-mode-gate.ts";
import {
  connectWallet,
  disconnectWallet,
  initWalletKit,
  walletAddress,
  walletNetworkPassphrase,
} from "@/adapters/wallet.ts";
import {
  configErrorMessage,
  loadLocalConfig,
  loadMainnetConfig,
  loadTestnetConfig,
} from "@/config/load-config.ts";
import {
  DEFAULT_NETWORK,
  localProfileFrom,
  LOCAL_UNCONFIGURED,
  mainnetProfileFrom,
  readStoredNetwork,
  storeNetwork,
  testnetProfileFrom,
  type NetworkId,
  type NetworkProfile,
} from "@/config/networks.ts";
import type { SanitizedDeployment } from "@/config/types.ts";

export type ProtocolStatus =
  | { kind: "missing_config"; message: string }
  | { kind: "ready" };

type ProtocolContextValue = {
  config: SanitizedDeployment | null;
  status: ProtocolStatus;
  networkId: NetworkId;
  profile: NetworkProfile;
  switchNetwork: (id: NetworkId) => void;
  /** A transaction is being signed or submitted; network switching waits for it. */
  txBusy: boolean;
  /** Marks a transaction in flight; call the returned function when it settles. */
  beginTx: () => () => void;
  protocolAvailable: boolean;
  address: string | null;
  signerKind: "wallet" | "agent" | null;
  agentAvailable: boolean;
  wrongNetwork: boolean;
  branch: BranchSnapshot | undefined;
  wallet: WalletSnapshot | undefined;
  branchLoading: boolean;
  branchError: Error | null;
  walletLoading: boolean;
  walletError: Error | null;
  connect: () => Promise<void>;
  connectAgent: () => Promise<void>;
  disconnect: () => Promise<void>;
  refresh: () => Promise<void>;
};

const ProtocolContext = createContext<ProtocolContextValue | null>(null);

export function ProtocolProvider({ children }: { children: ReactNode }) {
  const testnetConfig = loadTestnetConfig();
  const mainnetConfig = loadMainnetConfig();
  // Only consulted in dev builds; production has no local option at all.
  const loadedLocal = loadLocalConfig();
  const [networkId, setNetworkId] = useState<NetworkId>(
    () => readStoredNetwork() ?? DEFAULT_NETWORK,
  );
  const config =
    networkId === "testnet"
      ? testnetConfig
      : networkId === "mainnet"
        ? mainnetConfig
        : loadedLocal.ok
        ? loadedLocal.config
        : null;
  const [address, setAddress] = useState<string | null>(null);
  const [signerKind, setSignerKind] = useState<"wallet" | "agent" | null>(null);
  const [wrongNetwork, setWrongNetwork] = useState(false);
  const [txCount, setTxCount] = useState(0);
  const queryClient = useQueryClient();

  const beginTx = useCallback(() => {
    setTxCount((count) => count + 1);
    let settled = false;
    return () => {
      if (settled) return;
      settled = true;
      setTxCount((count) => count - 1);
    };
  }, []);

  const profile = useMemo<NetworkProfile>(() => {
    if (networkId === "testnet") {
      return testnetProfileFrom(testnetConfig);
    }
    if (networkId === "mainnet") {
      return mainnetProfileFrom(mainnetConfig);
    }
    return config ? localProfileFrom(config) : LOCAL_UNCONFIGURED;
  }, [config, mainnetConfig, networkId, testnetConfig]);

  const protocolAvailable = profile.protocolAvailable;

  useEffect(() => {
    initWalletKit(profile.passphrase);
  }, [profile.passphrase]);

  useEffect(() => {
    if (!config) {
      return;
    }
    let cancelled = false;
    void (async () => {
      const restored = networkId === "local" ? await restoreAgentMode(config) : null;
      if (cancelled) {
        return;
      }
      if (restored) {
        setWrongNetwork(false);
        setSignerKind("agent");
        setAddress(restored);
        return;
      }
      const value = await walletAddress();
      if (cancelled) {
        return;
      }
      setAddress(value);
      if (value) {
        setSignerKind("wallet");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [config, networkId]);

  useEffect(() => {
    if (!address) {
      setWrongNetwork(false);
      return;
    }
    void walletNetworkPassphrase().then((passphrase) => {
      setWrongNetwork(Boolean(passphrase && passphrase !== profile.passphrase));
    });
  }, [address, profile.passphrase]);

  const branchQuery = useQuery({
    queryKey: ["branch", networkId, config?.fingerprint],
    queryFn: () => fetchBranchSnapshot(config as SanitizedDeployment),
    refetchInterval: 30_000,
    enabled: Boolean(config) && protocolAvailable,
    retry: false,
  });

  const walletQuery = useQuery({
    queryKey: ["wallet", networkId, config?.fingerprint, address],
    queryFn: () => fetchWalletSnapshot(config as SanitizedDeployment, address as string),
    refetchInterval: 30_000,
    enabled:
      Boolean(config) && protocolAvailable && Boolean(address) && !wrongNetwork,
    retry: false,
  });

  const switchNetwork = useCallback(
    (id: NetworkId) => {
      // Never switch under a transaction being signed or submitted.
      if (id === networkId || txCount > 0) {
        return;
      }
      storeNetwork(id);
      if (signerKind === "agent") {
        stopAgentMode();
        setSignerKind(null);
        setAddress(null);
      }
      setWrongNetwork(false);
      setNetworkId(id);
      void queryClient.invalidateQueries();
    },
    [networkId, queryClient, signerKind, txCount],
  );

  const connect = useCallback(async () => {
    const next = await connectWallet();
    setSignerKind("wallet");
    setAddress(next);
  }, []);

  const connectAgent = useCallback(async () => {
    if (!config) {
      return;
    }
    const next = await startAgentMode(config);
    setWrongNetwork(false);
    setSignerKind("agent");
    setAddress(next);
  }, [config]);

  const disconnect = useCallback(async () => {
    await disconnectWallet();
    setSignerKind(null);
    setAddress(null);
  }, []);

  const refresh = useCallback(async () => {
    await Promise.all([branchQuery.refetch(), walletQuery.refetch()]);
    await queryClient.invalidateQueries();
  }, [branchQuery, queryClient, walletQuery]);

  const value = useMemo<ProtocolContextValue>(
    () => ({
      config,
      // Public networks always have a committed config; only local can be missing.
      status:
        networkId !== "local" || loadedLocal.ok
          ? { kind: "ready" }
          : { kind: "missing_config", message: configErrorMessage(loadedLocal) },
      networkId,
      profile,
      switchNetwork,
      txBusy: txCount > 0,
      beginTx,
      protocolAvailable,
      address,
      signerKind,
      agentAvailable: Boolean(
        config && protocolAvailable && isAgentModeAllowed(config),
      ),
      wrongNetwork,
      branch: branchQuery.data,
      wallet: walletQuery.data,
      branchLoading: branchQuery.isLoading,
      branchError: branchQuery.error,
      walletLoading: walletQuery.isLoading,
      walletError: walletQuery.error,
      connect,
      connectAgent,
      disconnect,
      refresh,
    }),
    [
      address,
      branchQuery.data,
      branchQuery.error,
      branchQuery.isLoading,
      connect,
      connectAgent,
      disconnect,
      loadedLocal,
      config,
      networkId,
      profile,
      protocolAvailable,
      switchNetwork,
      txCount,
      beginTx,
      refresh,
      signerKind,
      walletQuery.data,
      walletQuery.error,
      walletQuery.isLoading,
      wrongNetwork,
    ],
  );

  return <ProtocolContext.Provider value={value}>{children}</ProtocolContext.Provider>;
}

export function useProtocol(): ProtocolContextValue {
  const value = useContext(ProtocolContext);
  if (!value) {
    throw new Error("useProtocol must be used within ProtocolProvider");
  }
  return value;
}
