"use client";

/**
 * /dev/preview — the design-signoff surface (frontend-redesign P0).
 *
 * Renders the three highest-traffic surfaces (Today, Courses, a session)
 * with REAL Tailwind v4 and the new semantic tokens, plus one-click
 * Warm Paper / Warm Charcoal switching. Development only: the page route
 * calls notFound() in production.
 */
import { useState, type CSSProperties } from "react";
import { MoonIcon, SunIcon } from "lucide-react";
import { PreviewCourses } from "@/components/dev-preview/preview-courses";
import { PreviewSession } from "@/components/dev-preview/preview-session";
import { PreviewGallery } from "@/components/dev-preview/preview-gallery";
import { PreviewSidebar } from "@/components/dev-preview/preview-shell";
import { PreviewToday } from "@/components/dev-preview/preview-today";
import { BUILTIN_THEMES } from "@/src/core";
import type { PreviewRoute } from "@/components/dev-preview/preview-shell";
import { themeVars } from "@/src/core";

export function PreviewApp() {
	const [route, setRoute] = useState<PreviewRoute | "gallery">("today");
	const [themeId, setThemeId] = useState<"warm-paper" | "warm-charcoal">("warm-paper");
	const [collapsed, setCollapsed] = useState(false);

	const theme = BUILTIN_THEMES.find((candidate) => candidate.id === themeId)!;
	const vars = themeVars(theme.colors, theme.mode) as CSSProperties;

	return (
		<div
			data-testid="dev-preview"
			data-preview-theme={themeId}
			className={`lh-theme ${theme.mode} fixed inset-0 z-[100] flex overflow-hidden bg-surface-canvas font-ui text-ink-primary`}
			style={vars}
		>
			<PreviewSidebar
				route={route === "gallery" ? "today" : route}
				collapsed={collapsed}
				onToggle={() => setCollapsed((value) => !value)}
				onNavigate={setRoute}
			/>
			<div className="flex min-w-0 flex-1 flex-col">
				{/* Prototype chrome: theme + surface switch. Not part of the design. */}
				<div className="flex h-9 shrink-0 items-center justify-end gap-2 border-b border-border-subtle bg-surface-subtle px-4 text-xs text-ink-secondary">
					<span className="mr-auto tabular-nums">
						/ dev / preview · prototype · not shipped
					</span>
					{(["today", "courses", "session", "gallery"] as const).map((value) => (
						<button
							key={value}
							type="button"
							onClick={() => setRoute(value)}
							className={
								route === value
									? "rounded-control bg-surface-elevated px-2 py-0.5 font-medium text-ink-primary"
									: "rounded-control px-2 py-0.5 hover:bg-surface-hover hover:text-ink-primary"
							}
						>
							{value === "session" ? "Session" : value === "courses" ? "Courses" : value === "gallery" ? "Gallery" : "Today"}
						</button>
					))}
					<span className="mx-1 h-4 w-px bg-border-subtle" aria-hidden="true" />
					<button
						type="button"
						onClick={() => setThemeId("warm-paper")}
						aria-pressed={themeId === "warm-paper"}
						className={
							themeId === "warm-paper"
								? "inline-flex items-center gap-1.5 rounded-control bg-surface-elevated px-2 py-0.5 font-medium text-ink-primary"
								: "inline-flex items-center gap-1.5 rounded-control px-2 py-0.5 hover:bg-surface-hover hover:text-ink-primary"
						}
					>
						<SunIcon className="size-3.5" strokeWidth={1.6} />
						Warm Paper
					</button>
					<button
						type="button"
						onClick={() => setThemeId("warm-charcoal")}
						aria-pressed={themeId === "warm-charcoal"}
						className={
							themeId === "warm-charcoal"
								? "inline-flex items-center gap-1.5 rounded-control bg-surface-elevated px-2 py-0.5 font-medium text-ink-primary"
								: "inline-flex items-center gap-1.5 rounded-control px-2 py-0.5 hover:bg-surface-hover hover:text-ink-primary"
						}
					>
						<MoonIcon className="size-3.5" strokeWidth={1.6} />
						Warm Charcoal
					</button>
				</div>

				<main className="min-h-0 flex-1">
					{route === "today" && <PreviewToday />}
					{route === "courses" && <PreviewCourses />}
					{route === "session" && <PreviewSession />}
					{route === "gallery" && <PreviewGallery />}
				</main>
			</div>
		</div>
	);
}
