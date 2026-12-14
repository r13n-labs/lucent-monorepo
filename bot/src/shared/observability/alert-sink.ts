export type AlertSeverity = "info" | "warn" | "error";

export type OperationalAlert = {
  severity: AlertSeverity;
  eventClass: string;
  branchId: string | null;
  incidentKey: string;
  message: string;
  fields?: Record<string, string | number | boolean | null>;
  recovery?: boolean;
};

export interface AlertSink {
  send(alert: OperationalAlert): Promise<void>;
}
