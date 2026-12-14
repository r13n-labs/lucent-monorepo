import { Toast } from "@base-ui/react/toast";
import { XIcon } from "lucide-react";

import { cn } from "@/lib/utils";

import { toastManager } from "./toast-manager.ts";

export { toastManager };

/**
 * Base UI Toast is unstyled. Enter/exit/stack motion comes from these classes,
 * adapted from the official Base UI Tailwind demo for bottom-right placement.
 */
export function Toaster() {
  return (
    <Toast.Provider toastManager={toastManager} timeout={5000} limit={4}>
      <Toast.Portal>
        <Toast.Viewport
          className={cn(
            "fixed z-50 outline-none",
            "top-auto right-4 bottom-4 left-auto mx-auto w-[calc(100vw-2rem)]",
            "sm:right-8 sm:bottom-8 sm:w-[22.5rem]",
          )}
        >
          <ToastList />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}

function ToastList() {
  const { toasts } = Toast.useToastManager();
  return toasts.map((toast) => (
    <Toast.Root
      key={toast.id}
      toast={toast}
      swipeDirection={["down", "right"]}
      className={cn(
        // Geometry + stack (Base UI toast CSS variables)
        "[--gap:0.75rem] [--peek:0.75rem]",
        "[--scale:calc(max(0,1-(var(--toast-index)*0.1)))]",
        "[--shrink:calc(1-var(--scale))]",
        "[--height:var(--toast-frontmost-height,var(--toast-height))]",
        "[--offset-y:calc(var(--toast-offset-y)*-1+calc(var(--toast-index)*var(--gap)*-1)+var(--toast-swipe-movement-y))]",
        "absolute right-0 bottom-0 left-auto z-[calc(1000-var(--toast-index))] mr-0 w-full origin-bottom select-none",
        "h-[var(--height)] rounded-md",
        // Lucent surface
        "bg-[var(--lucent-material-row)] text-sm text-[var(--lucent-text-primary)] shadow-lg",
        "ring-1 ring-[rgb(255_255_255/10%)]",
        // Resting stacked transform
        "[transform:translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)-(var(--toast-index)*var(--peek))-(var(--shrink)*var(--height))))_scale(var(--scale))]",
        // Expanded stack
        "data-expanded:h-[var(--toast-height)]",
        "data-expanded:[transform:translateX(var(--toast-swipe-movement-x))_translateY(var(--offset-y))]",
        // Enter / exit (Base UI starting-style + ending-style)
        "data-starting-style:[transform:translateY(150%)]",
        "data-ending-style:opacity-0",
        "data-limited:opacity-0",
        "[&[data-ending-style]:not([data-limited]):not([data-swipe-direction])]:[transform:translateY(150%)]",
        "data-ending-style:data-[swipe-direction=down]:[transform:translateY(calc(var(--toast-swipe-movement-y)+150%))]",
        "data-ending-style:data-[swipe-direction=right]:[transform:translateX(calc(var(--toast-swipe-movement-x)+150%))_translateY(var(--offset-y))]",
        "data-ending-style:data-[swipe-direction=left]:[transform:translateX(calc(var(--toast-swipe-movement-x)-150%))_translateY(var(--offset-y))]",
        "data-ending-style:data-[swipe-direction=up]:[transform:translateY(calc(var(--toast-swipe-movement-y)-150%))]",
        // Motion
        "[transition:transform_0.5s_cubic-bezier(0.22,1,0.36,1),opacity_0.5s,height_0.15s]",
        "motion-reduce:transition-none",
        // Hit area between stacked toasts
        "after:absolute after:top-full after:left-0 after:h-[calc(var(--gap)+1px)] after:w-full after:content-['']",
      )}
    >
      <Toast.Content
        className={cn(
          "flex items-start gap-3 overflow-hidden p-3",
          // Only hide *behind* stacked toasts; front toast stays readable.
          "transition-opacity duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]",
          "data-behind:opacity-0 data-expanded:opacity-100",
          "motion-reduce:transition-none",
        )}
      >
        <div className="min-w-0 flex-1">
          <Toast.Title className="font-medium" />
          <Toast.Description className="text-muted-foreground mt-0.5 text-xs leading-snug wrap-break-word" />
        </div>
        <Toast.Close
          className="text-muted-foreground hover:text-foreground inline-flex size-6 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-[var(--lucent-control-text)]"
          aria-label="Dismiss"
        >
          <XIcon className="size-3.5" />
        </Toast.Close>
      </Toast.Content>
    </Toast.Root>
  ));
}
