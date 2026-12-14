import type { AlertManager } from "./alert-manager.js";
import type { OperationalAlert } from "./alert-sink.js";

export async function reportDependency(
  alerts: AlertManager,
  input: {
    healthy: boolean;
    eventClass: string;
    incidentKey: string;
    incidentMessage: string;
    recoveryMessage: string;
    severity?: "warn" | "error";
    fields?: OperationalAlert["fields"];
  },
): Promise<void> {
  const common = {
    eventClass: input.eventClass,
    incidentKey: input.incidentKey,
    branchId: null,
    ...(input.fields ? { fields: input.fields } : {}),
  };
  if (input.healthy)
    await alerts.recover({ ...common, severity: "info", message: input.recoveryMessage });
  else
    await alerts.incident({
      ...common,
      severity: input.severity ?? "error",
      message: input.incidentMessage,
    });
}
