import * as React from "react"

import { cn } from "@/lib/utils"

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "h-9 w-full min-w-0 rounded-control border border-border-default bg-surface-elevated px-3 py-1 font-ui text-sm text-ink-primary transition-colors outline-none selection:bg-primary selection:text-primary-foreground file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-ink-primary placeholder:text-ink-tertiary focus-visible:border-[var(--lh-accent)] focus-visible:ring-2 focus-visible:ring-accent-border disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger-border",
        className
      )}
      {...props}
    />
  )
}

export { Input }
