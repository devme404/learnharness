"use client";

import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { kbdEventForAction } from "@/src/core";

export interface OpenCommandPaletteDetail {
	mode?: "ask" | "all";
	initialQuery?: string;
}

const LazyCommandPaletteDialog = lazy(() => import("./command-palette-dialog"));

export function CommandPalette() {
	const [open, setOpen] = useState(false);
	const [hasOpened, setHasOpened] = useState(false);
	const [query, setQuery] = useState("");
	const [setupOpen, setSetupOpen] = useState(false);
	const [startError, setStartError] = useState<string | null>(null);
	const openRef = useRef(open);

	useEffect(() => {
		openRef.current = open;
	}, [open]);

	useEffect(() => {
		const kbdEvent = kbdEventForAction("open-command-palette");
		const onKbdOpen = () => {
			if (openRef.current) {
				setOpen(false);
				return;
			}
			setQuery("");
			setStartError(null);
			setHasOpened(true);
			setOpen(true);
		};
		const onCustomOpen = (e: Event) => {
			const detail = (e as CustomEvent<OpenCommandPaletteDetail | undefined>).detail;
			setQuery(detail?.initialQuery ?? "");
			setStartError(null);
			setHasOpened(true);
			setOpen(true);
		};
		window.addEventListener(kbdEvent, onKbdOpen);
		window.addEventListener("lh:open-command-palette", onCustomOpen);
		return () => {
			window.removeEventListener(kbdEvent, onKbdOpen);
			window.removeEventListener("lh:open-command-palette", onCustomOpen);
		};
	}, []);

	if (!hasOpened && !open && !setupOpen) return null;

	return (
		<Suspense fallback={null}>
			<LazyCommandPaletteDialog
				open={open}
				onOpenChange={setOpen}
				query={query}
				onQueryChange={setQuery}
				setupOpen={setupOpen}
				onSetupOpenChange={setSetupOpen}
				startError={startError}
				onStartErrorChange={setStartError}
			/>
		</Suspense>
	);
}
