import { defineConfig } from "cf/config";

// app.starusd.xyz: a static-assets-only Worker. The Cloudflare Vite plugin
// uploads the Vite client build as the Worker's assets, so there is no
// assets directory to configure here.
export default defineConfig({
	worker: {
		name: "starusd-app",
		compatibilityDate: "2026-09-07",
		workersDev: false,
		assets: {
			// Client-side routed SPA: deep links must serve index.html.
			notFoundHandling: "single-page-application",
		},
		domains: ["app.starusd.xyz"],
	},
});
