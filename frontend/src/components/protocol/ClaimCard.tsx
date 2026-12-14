import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatStarUsd, formatToken } from "@/domain/format.ts";

export function ClaimCard({
  title,
  asset,
  amount,
  onClaim,
  disabled,
  description,
}: {
  title: string;
  asset: string;
  amount: bigint;
  onClaim: () => void;
  disabled?: boolean;
  description?: string;
}) {
  const zero = amount <= 0n;
  const formatted =
    asset === "starUSD" ? formatStarUsd(amount) : formatToken(amount);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {description ? <p className="text-muted-foreground text-sm">{description}</p> : null}
        <p className="text-sm">
          {formatted} {asset}
        </p>
        <Button type="button" onClick={onClaim} disabled={disabled || zero}>
          Claim {asset}
        </Button>
      </CardContent>
    </Card>
  );
}
