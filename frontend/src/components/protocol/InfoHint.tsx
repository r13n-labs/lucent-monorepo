import { CircleHelp } from "lucide-react";

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/** Accessible "?" control that explains a nearby label on hover or focus. */
export function InfoHint({
  label,
  children,
  className,
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        delay={200}
        className={cn(
          "text-muted-foreground hover:text-foreground inline-flex size-4 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-[var(--lucent-control-text)] focus-visible:ring-offset-2 focus-visible:ring-offset-background",
          className,
        )}
        aria-label={`About ${label}`}
      >
        <CircleHelp className="size-3.5" aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent className="max-w-64 text-left leading-snug">
        {children}
      </TooltipContent>
    </Tooltip>
  );
}
