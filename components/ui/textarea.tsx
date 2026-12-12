import * as React from "react"

import { cn } from "@/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full rounded-control border border-border-default bg-surface-elevated px-3 py-2 font-ui text-sm text-ink-primary transition-colors outline-none placeholder:text-ink-tertiary focus-visible:border-[var(--lh-accent)] focus-visible:ring-2 focus-visible:ring-accent-border disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger-border",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
