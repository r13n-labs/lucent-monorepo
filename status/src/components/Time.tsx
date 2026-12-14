import { useNow } from "@/hooks/useNow.ts";
import { relativeTime, utcTime } from "@/lib/time.ts";

/** Relative time with the absolute UTC time on hover (title) and in dateTime. */
export function Time({ iso, prefix }: { iso: string; prefix?: string }) {
  const now = useNow();
  return (
    <time dateTime={iso} title={utcTime(iso)}>
      {prefix}
      {relativeTime(iso, now)}
    </time>
  );
}
