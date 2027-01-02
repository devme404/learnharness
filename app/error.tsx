"use client";

import Link from "next/link";
import { Button } from "@/components/ui/button";

export default function Error({
	error,
	reset,
}: {
	error: Error & { digest?: string };
	reset: () => void;
}) {
	return (
		<main className="flex min-h-dvh flex-1 items-center justify-center bg-background px-6 py-12">
			<div
				role="alert"
				className="w-full max-w-md rounded-card border border-border-subtle bg-surface-elevated p-6 shadow-[var(--shadow-card)]"
			>
				<p className="text-xs font-medium text-ink-tertiary">Error</p>
				<h1 className="mt-1.5 text-lg font-semibold tracking-tight text-ink-primary">
					Something went wrong
				</h1>
				<p className="mt-2 text-sm leading-relaxed text-ink-secondary">
					{error.message || "An unexpected error occurred while loading this view."}
				</p>
				<div className="mt-5 flex items-center gap-2">
					<Button type="button" size="sm" onClick={reset}>
						Try again
					</Button>
					<Button asChild size="sm" variant="outline">
						<Link href="/">Back to Today</Link>
					</Button>
				</div>
			</div>
		</main>
	);
}
