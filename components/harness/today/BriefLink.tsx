import Link from "next/link";
import type { ComponentPropsWithoutRef } from "react";

/** Next Link in the browser, a plain anchor in Electron/linkedom fixtures. */
export function TodayLink({
  href,
  children,
  ...props
}: ComponentPropsWithoutRef<"a"> & { href: string }) {
  if (typeof window !== "undefined" && typeof self === "undefined") {
    return (
      <a href={href} {...props}>
        {children}
      </a>
    );
  }
  return (
    <Link href={href} {...props}>
      {children}
    </Link>
  );
}
