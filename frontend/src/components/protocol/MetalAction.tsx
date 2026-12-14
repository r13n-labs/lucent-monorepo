import { MetalFx } from "metal-fx";
import {
  useEffect,
  useState,
  type ComponentProps,
  type ReactElement,
} from "react";

import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion.ts";

type MetalActionProps = {
  children: ReactElement;
} & Omit<ComponentProps<typeof MetalFx>, "children" | "paused" | "theme">;

/**
 * Primary CTA chrome via metal-fx. Defers the first mount one frame so React
 * Strict Mode's remount/IntersectionObserver race cannot freeze the shader.
 */
export function MetalAction({
  children,
  variant = "button",
  preset = "chromatic",
  strength = 0.9,
  ...props
}: MetalActionProps) {
  const reduceMotion = usePrefersReducedMotion();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const id = window.setTimeout(() => {
      if (!cancelled) setReady(true);
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
      setReady(false);
    };
  }, []);

  if (!ready) {
    return children;
  }

  return (
    <MetalFx
      variant={variant}
      preset={preset}
      theme="dark"
      strength={strength}
      paused={reduceMotion}
      {...props}
    >
      {children}
    </MetalFx>
  );
}
