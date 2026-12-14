import {
  Children,
  Fragment,
  isValidElement,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
} from "react";

import { cn } from "@/lib/utils";

function hasLayerSections(children: ReactNode): boolean {
  return Children.toArray(children).some((child): boolean => {
    if (!isValidElement(child)) {
      return false;
    }
    if (child.type === LayerCardPrimary || child.type === LayerCardSecondary) {
      return true;
    }
    if (child.type === Fragment) {
      const fragment = child as ReactElement<{ children?: ReactNode }>;
      return hasLayerSections(fragment.props.children);
    }
    return false;
  });
}

function LayerCardRoot({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  const layered = hasLayerSections(children);
  return (
    <div
      data-slot="layer-card"
      data-layered={layered ? "true" : "false"}
      className={cn(
        layered ? "lucent-layer-card" : "lucent-layer-card lucent-layer-card-surface",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

function LayerCardSecondary({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="layer-card-secondary"
      className={cn("lucent-layer-card-secondary", className)}
      {...props}
    />
  );
}

function LayerCardPrimary({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="layer-card-primary"
      className={cn("lucent-layer-card-primary", className)}
      {...props}
    />
  );
}

LayerCardRoot.displayName = "LayerCard";
LayerCardSecondary.displayName = "LayerCard.Secondary";
LayerCardPrimary.displayName = "LayerCard.Primary";

type LayerCardComponent = typeof LayerCardRoot & {
  Primary: typeof LayerCardPrimary;
  Secondary: typeof LayerCardSecondary;
};

/** Layered card shell adapted from Kumo’s Layer Card, using Lucent material tokens. */
export const LayerCard = Object.assign(LayerCardRoot, {
  Primary: LayerCardPrimary,
  Secondary: LayerCardSecondary,
}) as LayerCardComponent;
