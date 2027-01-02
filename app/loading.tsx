export default function Loading() {
	return (
		<main
			aria-busy="true"
			aria-live="polite"
			className="flex min-h-dvh flex-1 items-center justify-center bg-background px-6"
		>
			<p className="text-sm text-ink-tertiary">Loading…</p>
		</main>
	);
}
