"use client";

import { createContext, useContext, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Tabs — the design-system v2 tab strip (C3).
 *
 * A controlled, dependency-free composition: the caller owns the value and
 * renders the panel; Tabs/TabsList/TabsTrigger only supply the semantics
 * (tablist/tab/aria-selected) and the token styling. Triggers keep their
 * own `data-testid`, so existing tests migrate by swapping the element.
 */
const TabsContext = createContext<{ value: string; onValueChange: (value: string) => void } | null>(null);

export function Tabs({
	value,
	onValueChange,
	children,
	className,
}: {
	value: string;
	onValueChange: (value: string) => void;
	children: ReactNode;
	className?: string;
}) {
	return (
		<TabsContext.Provider value={{ value, onValueChange }}>
			<div className={cn("flex flex-col", className)}>{children}</div>
		</TabsContext.Provider>
	);
}

export function TabsList({
	children,
	label,
	className,
}: {
	children: ReactNode;
	/** Accessible name for the strip ("Curriculum sections"). */
	label: string;
	className?: string;
}) {
	const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
		const tabs = Array.from(
			event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([disabled])'),
		);
		if (tabs.length === 0) return;
		const currentIndex = tabs.indexOf(event.target as HTMLButtonElement);
		if (currentIndex === -1) return;
		let nextIndex = currentIndex;
		if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % tabs.length;
		else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
		else if (event.key === "Home") nextIndex = 0;
		else if (event.key === "End") nextIndex = tabs.length - 1;
		event.preventDefault();
		const nextTab = tabs[nextIndex];
		nextTab?.focus();
		nextTab?.click();
	};
	return (
		<div
			role="tablist"
			aria-label={label}
			onKeyDown={handleKeyDown}
			className={cn("flex items-center gap-0.5 rounded-control bg-surface-hover p-0.5", className)}
		>
			{children}
		</div>
	);
}

export function TabsTrigger({
	value,
	children,
	className,
	testid,
	icon,
	panelId,
}: {
	value: string;
	children: ReactNode;
	className?: string;
	testid?: string;
	icon?: ReactNode;
	panelId?: string;
}) {
	const context = useContext(TabsContext);
	const selected = context?.value === value;
	return (
		<button
			type="button"
			role="tab"
			aria-selected={selected}
			aria-controls={panelId}
			tabIndex={selected ? 0 : -1}
			data-testid={testid}
			onClick={() => context?.onValueChange(value)}
			className={cn(
				"flex h-7 items-center gap-1.5 rounded-control px-3 text-xs font-medium transition-colors",
				selected
					? "bg-surface-elevated text-ink-primary"
					: "text-ink-secondary hover:text-ink-primary",
				className,
			)}
		>
			{icon}
			{children}
		</button>
	);
}
