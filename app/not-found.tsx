import Link from "next/link";
import { Button } from "@/components/ui/button";

export default function NotFound() {
	return (
		<main className="flex min-h-dvh flex-1 items-center justify-center bg-background px-6 py-12">
			<div className="w-full max-w-md rounded-card border border-border-subtle bg-surface-elevated p-6 shadow-[var(--shadow-card)]">
				<p className="text-xs font-medium text-ink-tertiary">404</p>
				<h1 className="mt-1.5 text-lg font-semibold tracking-tight text-ink-primary">
					Page not found
				</h1>
				<p className="mt-2 text-sm leading-relaxed text-ink-secondary">
					That route does not exist or may have been moved.
				</p>
				<div className="mt-5 flex items-center gap-2">
					<Button asChild size="sm">
						<Link href="/">Back to Today</Link>
					</Button>
				</div>
			</div>
		</main>
	);
}
