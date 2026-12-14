export function isAgentModeAllowed(config: {
  flags: { local_network: boolean };
}): boolean {
  return Boolean(import.meta.env.DEV) && config.flags.local_network;
}
