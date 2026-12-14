import { InfoHint } from "./InfoHint.tsx";

/** Label row with an optional "?" tooltip for the term. */
export function LabelWithHint({
  label,
  hint,
  className,
}: {
  label: string;
  hint?: string;
  className?: string;
}) {
  return (
    <span className={className ?? "text-muted-foreground inline-flex items-center gap-1 text-sm"}>
      <span>{label}</span>
      {hint ? <InfoHint label={label}>{hint}</InfoHint> : null}
    </span>
  );
}
