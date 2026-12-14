import type { ReactNode } from "react";
import { Link, NavLink } from "react-router";

import { NetworkSwitcher } from "@/components/protocol/NetworkSwitcher.tsx";
import { WalletControl } from "@/components/protocol/WalletControl.tsx";
import { useProtocol } from "@/state/protocol.tsx";

const links = [
  { to: "/vaults", label: "Vaults" },
  { to: "/troves", label: "Troves" },
  { to: "/stability-pool", label: "Stability Pool" },
  { to: "/redeem", label: "Redeem" },
];

export function AppShell({ children }: { children: ReactNode }) {
  const { protocolAvailable } = useProtocol();
  return (
    <div className="lucent-app">
      <a className="lucent-skip-link" href="#main-content">
        Skip to content
      </a>
      <div className="lucent-shell flex flex-col">
        <header className="lucent-header">
          <div className="lucent-header-inner">
            <div className="lucent-header-primary flex flex-wrap items-center gap-6">
              <Link className="lucent-brand" to="/vaults" aria-label="Lucent vaults">
                <img
                  className="lucent-brand-mark"
                  src="/lucent-mark.png"
                  alt=""
                  width={24}
                  height={24}
                  decoding="async"
                />
                Lucent
              </Link>
              {protocolAvailable ? (
                <nav aria-label="Primary">
                  <ul className="lucent-nav-list">
                    {links.map((link) => (
                      <li key={link.to}>
                        <NavLink to={link.to} className="lucent-nav-link">
                          {link.label}
                        </NavLink>
                      </li>
                    ))}
                  </ul>
                </nav>
              ) : null}
            </div>
            <div className="lucent-header-account flex flex-wrap items-center gap-3">
              <NetworkSwitcher />
              <WalletControl />
            </div>
          </div>
        </header>
        <main id="main-content" className="lucent-main">
          {children}
        </main>
      </div>
    </div>
  );
}
