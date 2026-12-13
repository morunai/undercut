import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils";

/** Button variants and sizes from patterns §15 (sizes = size.control.*: 24 / 28 / 32 / 36). */
const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-sm font-medium transition-colors duration-fast disabled:pointer-events-none disabled:opacity-(--ccx-opacity-disabled) [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        /** Near-white; at most one per surface. */
        primary: "bg-action-primary-bg text-action-primary-fg hover:bg-action-primary-bg-hover",
        secondary: "bg-fill-selected text-text-primary hover:bg-fill-pressed",
        ghost: "text-text-secondary hover:bg-fill-hover hover:text-text-primary",
        outline: "border border-border-strong text-text-primary hover:bg-fill-hover",
        destructive: "bg-action-destructive-bg text-action-destructive-fg hover:bg-action-destructive-bg-hover",
      },
      size: {
        sm: "h-(--ccx-size-control-xs) px-2 text-sm [&_svg]:size-3.5",
        md: "h-(--ccx-size-control-sm) px-2.5 text-md [&_svg]:size-4",
        lg: "h-(--ccx-size-control-md) px-3 text-md [&_svg]:size-4",
        icon: "size-(--ccx-size-control-sm) [&_svg]:size-4",
        "icon-sm": "size-(--ccx-size-control-xs) [&_svg]:size-3.5",
      },
    },
    defaultVariants: { variant: "ghost", size: "md" },
  },
);

export interface ButtonProps extends React.ComponentProps<"button">, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export function Button({ className, variant, size, asChild = false, type = "button", ...props }: ButtonProps) {
  const Comp = asChild ? Slot : "button";
  return <Comp type={type} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}
