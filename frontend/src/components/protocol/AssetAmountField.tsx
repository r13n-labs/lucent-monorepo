import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { formatStarUsd, formatToken } from "@/domain/format.ts";

export function AssetAmountField({
  id,
  label,
  asset,
  value,
  onChange,
  description,
  error,
  max,
}: {
  id: string;
  label: string;
  asset: string;
  value: string;
  onChange: (value: string) => void;
  description?: string;
  error?: string;
  /** Max fill amount in token base units. When set and > 0, shows Max + balance on the label row. */
  max?: bigint | null;
}) {
  const showMax = typeof max === "bigint" && max > 0n;
  const maxLabel =
    asset === "starUSD" ? formatStarUsd(max ?? 0n) : formatToken(max ?? 0n);

  return (
    <Field>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FieldLabel htmlFor={id}>
          {label} ({asset})
        </FieldLabel>
        {showMax ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-muted-foreground hover:text-foreground h-auto px-1.5 py-0.5 font-normal"
            onClick={() => {
              if (typeof max === "bigint") {
                // Full token precision so parseToken round-trips without rounding loss.
                onChange(formatToken(max));
              }
            }}
            aria-label={`Use maximum ${maxLabel} ${asset}`}
          >
            Max {maxLabel} {asset}
          </Button>
        ) : null}
      </div>
      {description ? <FieldDescription>{description}</FieldDescription> : null}
      <Input
        id={id}
        inputMode="decimal"
        autoComplete="off"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
      />
      {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
    </Field>
  );
}
