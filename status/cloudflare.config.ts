import { bindings, defineConfig } from "cf/config";

// status.starusd.xyz: static assets (the Vite client build) plus a tiny Worker
// that only proxies the monitor's two public read-only JSON endpoints.
export default defineConfig({
	worker: {
		name: "starusd-status",
		compatibilityDate: "2026-09-07",
		workersDev: false,
		entrypoint: "./worker/index.ts",
		assets: {
			// Single page, no routing; unknown paths serve index.html.
			notFoundHandling: "single-page-application",
			// Only /api/* runs the Worker script; everything else is a static asset.
			runWorkerFirst: ["/api/*"],
		},
		// Plain, non-secret Worker vars.
		env: {
			// Base URL of the read-only operations monitor (no trailing path).
			MONITOR_API_URL: bindings.text("https://aws1.r13n.dev/lucent-monitor"),
			// Stellar network the monitor watches; selects the explorer links.
			STELLAR_NETWORK: bindings.text("mainnet"),
		},
		domains: ["status.starusd.xyz"],
	},
});
