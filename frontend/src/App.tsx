import { Navigate, Route, Routes } from "react-router";

import { AppShell } from "@/components/protocol/AppShell.tsx";
import { OpenVaultPage } from "@/pages/OpenVaultPage.tsx";
import { RedeemPage } from "@/pages/RedeemPage.tsx";
import { StabilityPoolPage } from "@/pages/StabilityPoolPage.tsx";
import { TrovesPage } from "@/pages/TrovesPage.tsx";
import { TestnetPage } from "@/pages/TestnetPage.tsx";
import { VaultDetailPage } from "@/pages/VaultDetailPage.tsx";
import { VaultsPage } from "@/pages/VaultsPage.tsx";
import { XlmBranchPage } from "@/pages/XlmBranchPage.tsx";
import { useProtocol } from "@/state/protocol.tsx";

export default function App() {
  const { protocolAvailable } = useProtocol();
  return (
    <AppShell>
      {protocolAvailable ? (
        <Routes>
          <Route path="/" element={<Navigate to="/vaults" replace />} />
          <Route path="/vaults" element={<VaultsPage />} />
          <Route path="/vaults/xlm" element={<XlmBranchPage />} />
          <Route path="/vaults/xlm/new" element={<OpenVaultPage />} />
          <Route path="/vaults/xlm/:troveId" element={<VaultDetailPage />} />
          <Route path="/troves" element={<TrovesPage />} />
          <Route path="/stability-pool" element={<StabilityPoolPage />} />
          <Route path="/redeem" element={<RedeemPage />} />
        </Routes>
      ) : (
        <TestnetPage />
      )}
    </AppShell>
  );
}
