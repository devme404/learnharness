"use client";

export default function GlobalError({
	error,
	reset,
}: {
	error: Error & { digest?: string };
	reset: () => void;
}) {
	return (
		<html lang="en">
			<body
				style={{
					margin: 0,
					minHeight: "100dvh",
					display: "flex",
					alignItems: "center",
					justifyContent: "center",
					padding: "24px",
					backgroundColor: "var(--background, #fafaf8)",
					color: "var(--foreground, #1c1b18)",
					fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif",
				}}
			>
				<div
					role="alert"
					style={{
						width: "100%",
						maxWidth: "420px",
						borderRadius: "var(--lh-radius-card, 10px)",
						border: "1px solid var(--border, #e5e3dc)",
						backgroundColor: "var(--surface-elevated, #ffffff)",
						padding: "24px",
					}}
				>
					<p
						style={{
							margin: 0,
							fontSize: "12px",
							fontWeight: 500,
							color: "var(--muted-foreground, #6b685f)",
						}}
					>
						Application error
					</p>
					<h1
						style={{
							margin: "6px 0 0",
							fontSize: "18px",
							fontWeight: 600,
							letterSpacing: "-0.01em",
						}}
					>
						Something went wrong
					</h1>
					<p
						style={{
							margin: "8px 0 0",
							fontSize: "14px",
							lineHeight: 1.5,
							color: "var(--muted-foreground, #6b685f)",
						}}
					>
						{error.message || "An unexpected error prevented the app from rendering."}
					</p>
					<button
						type="button"
						onClick={reset}
						style={{
							marginTop: "20px",
							height: "32px",
							padding: "0 12px",
							borderRadius: "6px",
							border: "none",
							backgroundColor: "var(--primary, #1c1b18)",
							color: "var(--primary-foreground, #fafaf8)",
							fontSize: "13px",
							fontWeight: 500,
							cursor: "pointer",
						}}
					>
						Try again
					</button>
				</div>
			</body>
		</html>
	);
}
