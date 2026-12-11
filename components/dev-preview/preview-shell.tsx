"use client";

/**
 * Prototype primitives for /dev/preview (frontend-redesign P0).
 *
 * These are deliberately small and static: the page exists to sign off
 * color temperature, type scale, spacing, and information architecture
 * before the real component library (P1) and workspaces (P2–P5) adopt it.
 * All colors come from the semantic layer (app/globals.css), never literals.
 */
import type { ReactNode } from "react";
import {
	ActivityIcon,
	BookOpenIcon,
	CalendarCheck2Icon,
	Code2Icon,
	NetworkIcon,
	PanelLeftCloseIcon,
	PanelLeftOpenIcon,
	PlusIcon,
	SearchIcon,
	SettingsIcon,
	ZapIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";

export type PreviewRoute = "today" | "courses" | "session";

export const PREVIEW_NAV = [
	{ id: "today", label: "Today", icon: CalendarCheck2Icon },
	{ id: "courses", label: "Courses", icon: BookOpenIcon },
	{ id: "graph", label: "Graph", icon: NetworkIcon },
	{ id: "drills", label: "Drills", icon: ZapIcon },
	{ id: "code", label: "Code", icon: Code2Icon },
] as const;

const CONTEXT: Record<PreviewRoute, { title: string; rows: string[] }> = {
	today: {
		title: "Recent",
		rows: ["Impedance matching, part 2", "Bode plots by hand", "Laplace ROC drill"],
	},
	courses: {
		title: "Spring 2027",
		rows: ["Analog Circuits", "Signals & Systems", "Linear Algebra"],
	},
	session: {
		title: "Recent",
		rows: ["Impedance matching, part 2", "Bode plots by hand", "Laplace ROC drill"],
	},
};

/** The single context sidebar: 240px open, 56px collapsed. */
export function PreviewSidebar({
	route,
	collapsed,
	onToggle,
	onNavigate,
}: {
	route: PreviewRoute;
	collapsed: boolean;
	onToggle: () => void;
	onNavigate: (route: PreviewRoute) => void;
}) {
	const context = CONTEXT[route];
	return (
		<aside
			data-testid="preview-sidebar"
			aria-label="Workspace sidebar"
			className="flex shrink-0 flex-col border-r border-border-subtle bg-surface-subtle transition-[width] duration-200"
			style={{ width: collapsed ? 56 : 240 }}
		>
			<div className="flex h-14 items-center justify-between gap-2 px-3">
				{!collapsed && (
					<span className="text-[13px] font-semibold tracking-tight text-ink-primary">Dtudy</span>
				)}
				<button
					type="button"
					onClick={onToggle}
					aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
					className="flex size-7 items-center justify-center rounded-[6px] text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
				>
					{collapsed ? (
						<PanelLeftOpenIcon className="size-4" strokeWidth={1.6} />
					) : (
						<PanelLeftCloseIcon className="size-4" strokeWidth={1.6} />
					)}
				</button>
			</div>

			<nav aria-label="Workspaces" className="flex flex-col gap-0.5 px-2">
				{PREVIEW_NAV.map((item) => {
					const active = item.id === route;
					const included = item.id === "today" || item.id === "courses";
					return (
						<button
							key={item.id}
							type="button"
							disabled={!included}
							title={included ? undefined : "Not part of this prototype"}
							aria-current={active ? "page" : undefined}
							onClick={() => {
								if (item.id === "today" || item.id === "courses") onNavigate(item.id);
							}}
							className={cn(
								"flex h-8 items-center gap-2.5 rounded-[6px] px-2 text-[13px] transition-colors disabled:cursor-default disabled:opacity-45",
								active
									? "bg-surface-elevated font-medium text-ink-primary"
									: "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary",
								collapsed && "justify-center px-0",
							)}
						>
							<item.icon className="size-4 shrink-0" strokeWidth={1.6} />
							{!collapsed && <span className="truncate">{item.label}</span>}
						</button>
					);
				})}
			</nav>

			<div className="mt-3 px-2">
				<button
					type="button"
					className={cn(
						"flex h-8 w-full items-center gap-2 rounded-[6px] bg-accent-solid px-2.5 text-[13px] font-medium text-ink-on-accent transition-opacity hover:opacity-90",
						collapsed && "justify-center px-0",
					)}
				>
					<PlusIcon className="size-4 shrink-0" strokeWidth={1.8} />
					{!collapsed && <span>New session</span>}
				</button>
			</div>

			<div className="mt-5 flex min-h-0 flex-1 flex-col px-2">
				{!collapsed && (
					<>
						<p className="px-1 pb-2 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-tertiary">
							{context.title}
						</p>
						<label className="mb-2 flex h-7 items-center gap-1.5 rounded-[6px] border border-border-subtle bg-surface-canvas px-2">
							<SearchIcon className="size-3.5 text-ink-tertiary" strokeWidth={1.6} />
							<span className="text-[12.5px] text-ink-tertiary">Search</span>
						</label>
						<ul className="flex flex-col">
							{context.rows.map((row, index) => (
								<li key={row}>
									<button
										type="button"
										onClick={() => onNavigate("session")}
										className={cn(
											"flex h-8 w-full items-center truncate rounded-[6px] px-1.5 text-left text-[13px]",
											index === 0
												? "bg-surface-elevated text-ink-primary"
												: "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary",
										)}
									>
										{row}
									</button>
								</li>
							))}
						</ul>
					</>
				)}
			</div>

			<div className="flex flex-col gap-0.5 border-t border-border-subtle p-2">
				{[
					{ label: "Command palette", icon: SearchIcon, hint: "⌘K" },
					{ label: "Background activity", icon: ActivityIcon },
					{ label: "Settings", icon: SettingsIcon, hint: "⌘," },
				].map((item) => (
					<button
						key={item.label}
						type="button"
						aria-label={item.label}
						className={cn(
							"flex h-8 items-center gap-2.5 rounded-[6px] px-2 text-[13px] text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary",
							collapsed && "justify-center px-0",
						)}
					>
						<item.icon className="size-4 shrink-0" strokeWidth={1.6} />
						{!collapsed && <span className="flex-1 text-left">{item.label}</span>}
						{!collapsed && item.hint && (
							<span className="text-[11px] text-ink-tertiary">{item.hint}</span>
						)}
					</button>
				))}
			</div>
		</aside>
	);
}

/** The one page header: 56px, sans 20/600, at most one primary action. */
export function PreviewPageHeader({
	title,
	subtitle,
	actions,
}: {
	title: string;
	subtitle?: string;
	actions?: ReactNode;
}) {
	return (
		<header className="flex h-14 shrink-0 items-center gap-3 border-b border-border-subtle px-6 select-none">
			<div className="min-w-0">
				<h1 className="truncate text-[20px] font-semibold leading-tight tracking-tight text-ink-primary">
					{title}
				</h1>
				{subtitle && (
					<p className="truncate text-[12.5px] leading-tight text-ink-secondary">{subtitle}</p>
				)}
			</div>
			<div className="flex-1" aria-hidden="true" />
			{actions}
		</header>
	);
}

export function PreviewButton({
	children,
	variant = "quiet",
	className,
}: {
	children: ReactNode;
	variant?: "quiet" | "solid" | "ghost";
	className?: string;
}) {
	return (
		<button
			type="button"
			className={cn(
				"inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2.5 text-[12.5px] font-medium transition-colors",
				variant === "solid" &&
					"bg-accent-solid text-ink-on-accent hover:opacity-90",
				variant === "quiet" &&
					"border border-border-default bg-surface-elevated text-ink-primary hover:bg-surface-hover",
				variant === "ghost" && "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary",
				className,
			)}
		>
			{children}
		</button>
	);
}

/** A status is a 6px dot + quiet text; pills are reserved for trouble. */
export function PreviewDot({
	tone = "neutral",
	children,
}: {
	tone?: "neutral" | "success" | "warning" | "danger" | "info";
	children: ReactNode;
}) {
	const color =
		tone === "success"
			? "var(--success-fg)"
			: tone === "warning"
				? "var(--warning-fg)"
				: tone === "danger"
					? "var(--danger-fg)"
					: tone === "info"
						? "var(--info-fg)"
						: "var(--ink-tertiary)";
	return (
		<span className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-secondary">
			<span
				aria-hidden="true"
				className="size-1.5 shrink-0 rounded-full"
				style={{ backgroundColor: color }}
			/>
			{children}
		</span>
	);
}

export function PreviewProgress({
	value,
	tone = "accent",
	className,
}: {
	value: number;
	tone?: "accent" | "success" | "warning";
	className?: string;
}) {
	const color =
		tone === "success"
			? "var(--success-fg)"
			: tone === "warning"
				? "var(--warning-fg)"
				: "var(--accent-solid)";
	return (
		<div
			role="progressbar"
			aria-valuenow={Math.round(value)}
			aria-valuemin={0}
			aria-valuemax={100}
			className={cn("h-1.5 w-full overflow-hidden rounded-full bg-surface-hover", className)}
		>
			<div
				className="h-full rounded-full transition-[width] duration-300"
				style={{ width: `${Math.max(0, Math.min(100, value))}%`, backgroundColor: color }}
			/>
		</div>
	);
}

export function PreviewSegmented<T extends string>({
	options,
	value,
	onChange,
	label,
}: {
	options: ReadonlyArray<{ value: T; label: string }>;
	value: T;
	onChange: (value: T) => void;
	label: string;
}) {
	return (
		<div
			role="group"
			aria-label={label}
			className="inline-flex items-center gap-0.5 rounded-[6px] bg-surface-hover p-0.5"
		>
			{options.map((option) => (
				<button
					key={option.value}
					type="button"
					aria-pressed={value === option.value}
					onClick={() => onChange(option.value)}
					className={cn(
						"h-6 rounded-[4px] px-2 text-[12px] transition-colors",
						value === option.value
							? "bg-surface-elevated font-medium text-ink-primary shadow-[0_1px_1px_rgb(0_0_0/0.06)]"
							: "text-ink-secondary hover:text-ink-primary",
					)}
				>
					{option.label}
				</button>
			))}
		</div>
	);
}
