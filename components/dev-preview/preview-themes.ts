/**
 * The two palettes the redesign prototypes (frontend-redesign P0).
 *
 * They live here only while the prototype is the source of truth: P1 moves
 * these exact values into `src/core/themes.ts` as the built-in `warm-paper`
 * and `warm-charcoal` defaults and this module disappears.
 */
import type { ThemeColors } from "@/src/core";

export const WARM_PAPER: ThemeColors = {
	background: "#fafaf8",
	surface: "#f4f3ef",
	border: "#e5e3dc",
	text: "#1c1b18",
	textMuted: "#6b685f",
	accent: "#3b5b8c",
	bold: "#0e0d0b",
	italic: "#4a4740",
	code: "#35507a",
	error: "#c4454d",
	success: "#2e7d5b",
	warning: "#b8731e",
};

export const WARM_CHARCOAL: ThemeColors = {
	background: "#141413",
	surface: "#1c1b19",
	border: "#2c2a27",
	text: "#eceae4",
	textMuted: "#9a968c",
	accent: "#7d9ce0",
	bold: "#fbfaf6",
	italic: "#c7c2b7",
	code: "#9fbbea",
	error: "#e56b73",
	success: "#4bb584",
	warning: "#e09f42",
};

export type PreviewThemeId = "warm-paper" | "warm-charcoal";

export const PREVIEW_THEMES: Record<
	PreviewThemeId,
	{ label: string; mode: "light" | "dark"; colors: ThemeColors }
> = {
	"warm-paper": { label: "Warm Paper", mode: "light", colors: WARM_PAPER },
	"warm-charcoal": { label: "Warm Charcoal", mode: "dark", colors: WARM_CHARCOAL },
};
