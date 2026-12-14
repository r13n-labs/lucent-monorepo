import { CircleCheck, CircleHelp, CircleOff, CircleX, TriangleAlert } from "lucide-react";

import { Badge } from "@/components/ui/badge.tsx";
import { isNotMonitored } from "@/lib/overall.ts";
import type { Check, CheckStatus } from "@/lib/types.ts";

type BadgeKind = CheckStatus | "not-monitored";

const META: Record<BadgeKind, { label: string; Icon: typeof CircleCheck }> = {
  ok: { label: "OK", Icon: CircleCheck },
  warning: { label: "Warning", Icon: TriangleAlert },
  critical: { label: "Critical", Icon: CircleX },
  unknown: { label: "Unknown", Icon: CircleHelp },
  "not-monitored": { label: "Not monitored", Icon: CircleOff },
};

/** Colour + text label + distinct icon shape: never colour alone. */
export function StatusBadge({ status, check }: { status: CheckStatus; check?: Pick<Check, "status" | "evidence" | "notify"> }) {
  const kind: BadgeKind = check && isNotMonitored(check) ? "not-monitored" : status;
  const { label, Icon } = META[kind];
  return (
    <Badge variant="outline" className="lucent-status shrink-0" data-status={kind}>
      <Icon aria-hidden="true" />
      {label}
    </Badge>
  );
}
