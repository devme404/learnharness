"use client";

/**
 * The live component gallery (frontend-redesign P1): every design-system-v2
 * primitive rendered with real Tailwind and the semantic tokens, under the
 * current preview theme. This is the one place to eyeball hover, focus,
 * selected and attention states in Warm Paper and Warm Charcoal without
 * hunting through workspaces.
 */
import { useEffect, useRef, useState } from "react";
import { BookOpenIcon, PlusIcon } from "lucide-react";
import { Badge, CounterBadge, StatusDot } from "@/components/ui/badge";
import { Card, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { ListRow, ListRowMeta, ListRowTitle } from "@/components/ui/list-row";
import { Kbd, ProgressBar, Stat } from "@/components/ui/primitives";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SettingRow } from "@/components/ui/setting-row";
import { Sheet } from "@/components/ui/sheet";
import { Dialog } from "@/components/ui/dialog";
import { Select } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Menu, MenuItem } from "@/components/ui/menu";
import { StatusBadge } from "@/components/ui/status-badge";
import { Button } from "@/components/ui/button";
import { PreviewPageHeader } from "@/components/dev-preview/preview-shell";

function Section({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
	return (
		<section className="border-b border-border-subtle py-6 first:pt-0 last:border-0">
			<h2 className="text-xs font-medium text-ink-tertiary">{title}</h2>
			{note && <p className="mt-1 text-sm text-ink-secondary">{note}</p>}
			<div className="mt-4">{children}</div>
		</section>
	);
}

export function PreviewGallery() {
	const [view, setView] = useState("canvas");
	const [sheet, setSheet] = useState(false);
	const [tab, setTab] = useState("courses");
	const [pacing, setPacing] = useState("steady");
	const [dialog, setDialog] = useState(false);
	const [menu, setMenu] = useState(false);
	const menuAnchor = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (!menu) return;
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target as Node;
			const panel = document.querySelector<HTMLElement>('[data-testid="gallery-menu"]');
			if (menuAnchor.current?.contains(target) || panel?.contains(target)) return;
			setMenu(false);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [menu]);
	return (
		<div className="flex h-full min-h-0 flex-col">
			<PreviewPageHeader title="Design system" subtitle="Warm Paper / Warm Charcoal" />
			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto w-full max-w-[820px] px-8 py-7">
					<Section title="Surfaces & elevation" note="Page content gets at most one bordered container.">
						<div className="grid gap-3 sm:grid-cols-2">
							<Card>
								<CardTitle>Elevated card</CardTitle>
								<p className="mt-1 text-sm text-ink-secondary">surface-elevated + hairline. No shadow.</p>
							</Card>
							<Card tone="subtle">
								<CardTitle>Subtle well</CardTitle>
								<p className="mt-1 text-sm text-ink-secondary">surface-subtle, no border.</p>
							</Card>
						</div>
					</Section>

					<Section title="Status: dot by default, chip only for exceptions">
						<div className="flex flex-wrap items-center gap-x-6 gap-y-3">
							<StatusDot tone="neutral" label="Idle" />
							<StatusDot tone="success" label="On track" />
							<StatusDot tone="warning" label="Behind" />
							<StatusDot tone="info" label="In progress" />
							<Badge attention tone="danger">
								2d overdue
							</Badge>
							<Badge attention tone="warning">
								Needs review
							</Badge>
							<CounterBadge>14 concepts</CounterBadge>
							<StatusBadge text="Quiet status" color="var(--success-fg)" />
							<StatusBadge text="Plugin chip" color="var(--accent-solid)" variant="chip" />
						</div>
					</Section>

					<Section title="Controls">
						<div className="flex flex-wrap items-center gap-3">
							<Button size="sm">Solid action</Button>
							<Button size="sm" variant="outline">
								Quiet action
							</Button>
							<Button size="sm" variant="ghost">
								Ghost
							</Button>
							<Button size="sm" variant="outline">
								<PlusIcon className="size-3.5" strokeWidth={1.6} />
								With icon
							</Button>
							<SegmentedControl
								label="View mode"
								value={view}
								onChange={setView}
								options={[
									{ value: "canvas", label: "Canvas" },
									{ value: "table", label: "Table" },
								]}
							/>
							<span className="flex items-center gap-1 text-sm text-ink-secondary">
								<Kbd>⌘</Kbd>
								<Kbd>K</Kbd>
							</span>
						</div>
					</Section>

					<Section title="Rows">
						<div className="divide-y divide-border-subtle border-y border-border-subtle">
							<ListRow height="md" selected leading={<span className="size-1.5 rounded-full bg-success-fg" />}>
								<ListRowTitle>Reflection and the Smith chart</ListRowTitle>
								<ListRowMeta>Fundamentals of Analog Circuits · Ready</ListRowMeta>
							</ListRow>
							<ListRow
								as="button"
								height="md"
								leading={<span className="size-1.5 rounded-full bg-ink-tertiary" />}
								trailing={<span className="text-sm tabular-nums text-ink-secondary">25 min</span>}
							>
								<ListRowTitle>Lost lines and attenuation</ListRowTitle>
								<ListRowMeta>Outline · no material yet</ListRowMeta>
							</ListRow>
						</div>
					</Section>

					<Section title="Progress & stats">
						<div className="flex items-center gap-6">
							<div className="min-w-0 flex-1">
								<ProgressBar label="Daily budget" value={78} />
							</div>
							<ProgressBar label="Milestone readiness" value={68} tone="warning" className="w-32" />
							<ProgressBar label="Complete" value={100} tone="success" className="w-24" />
						</div>
						<div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
							<Stat label="Chapters" value="9 / 21" hint="2 in progress" />
							<Stat label="Retention" value="84%" hint="target 80%" />
							<Stat label="Due today" value="3" />
							<Stat label="Streak" value="6 days" />
						</div>
					</Section>

					<Section title="Tabs, select, menu">
						<Tabs value={tab} onValueChange={setTab}>
							<TabsList label="Gallery tabs">
								<TabsTrigger value="courses" testid="gallery-tab-courses">Courses</TabsTrigger>
								<TabsTrigger value="import" testid="gallery-tab-import">Import</TabsTrigger>
							</TabsList>
						</Tabs>
						<p className="mt-2 text-sm text-ink-secondary">Selected panel: {tab}</p>
						<div className="mt-4 flex flex-wrap items-center gap-3">
							<Select
								aria-label="Gallery pacing"
								value={pacing}
								onChange={(event) => setPacing(event.target.value)}
							>
								<option value="recovery">Recovery</option>
								<option value="steady">Steady</option>
								<option value="sprint">Sprint</option>
							</Select>
							<span className="relative">
								<button
									ref={menuAnchor}
									type="button"
									aria-haspopup="menu"
									aria-expanded={menu}
									onClick={() => setMenu((value) => !value)}
									className="flex h-8 items-center gap-1.5 rounded-control border border-border-subtle bg-surface-elevated px-2.5 text-sm text-ink-primary transition-colors hover:bg-surface-hover"
								>
									<span className="text-ink-secondary">Menu</span>
									<span aria-hidden>▾</span>
								</button>
								{menu && (
									<Menu
										testid="gallery-menu"
										anchorRef={menuAnchor}
										onClose={() => {
											setMenu(false);
											return "closed";
										}}
										menuProps={{ role: "menu", "aria-label": "Gallery menu" }}
									>
										<MenuItem onSelect={() => setMenu(false)}>Start session</MenuItem>
										<MenuItem onSelect={() => setMenu(false)}>Open graph</MenuItem>
										<MenuItem danger onSelect={() => setMenu(false)}>Delete…</MenuItem>
									</Menu>
								)}
							</span>
						</div>
					</Section>

					<Section title="Settings rows">
						<SettingRow label="Compact session list" description="One line per session in the sidebar." control={<Badge>Off</Badge>} />
						<SettingRow label="Transcript width" hint="46 rem" control={<Badge>Slider</Badge>} />
						<SettingRow stacked label="Heading weight" description="Applies to every transcript heading." control={<ProgressBar label="Heading weight" value={65} />} />
					</Section>

					<Section title="Empty state">
						<Card tone="subtle" padding="none">
							<EmptyState
								icon={BookOpenIcon}
								title="No chapters yet"
								description="Import a syllabus to schedule the first concepts."
								actions={
									<>
										<Button size="sm">Import syllabus</Button>
										<Button size="sm" variant="outline">
											Browse courses
										</Button>
									</>
								}
							/>
						</Card>
					</Section>

					<Section title="Centered dialog">
						<Button size="sm" variant="outline" onClick={() => setDialog(true)}>
							Open dialog
						</Button>
						<Dialog
							open={dialog}
							onClose={() => setDialog(false)}
							title="Replace the saved plan"
							description="The same HostDialog contract as Sheet, centered."
							width={520}
							footer={
								<>
									<Button size="sm" variant="ghost" onClick={() => setDialog(false)}>
										Cancel
									</Button>
									<Button size="sm" onClick={() => setDialog(false)}>
										Replace
									</Button>
								</>
							}
						>
							<p className="text-sm leading-relaxed text-ink-primary">
								Dialogs are the centered geometry of the one shell; Escape, focus return and
								background inertness are shared.
							</p>
						</Dialog>
					</Section>

					<Section title="Overlay shell (Sheet)">
						<Button size="sm" variant="outline" onClick={() => setSheet(true)}>
							Open sheet
						</Button>
						<Sheet
							open={sheet}
							onClose={() => setSheet(false)}
							title="Negotiate schedule"
							description="Same shell for all five harness drawers."
							footer={
								<>
									<Button size="sm" variant="ghost" onClick={() => setSheet(false)}>
										Cancel
									</Button>
									<Button size="sm" onClick={() => setSheet(false)}>
										Apply
									</Button>
								</>
							}
						>
							<p className="text-base leading-relaxed text-ink-primary">
								The sheet owns Escape, focus return, background inertness and scroll lock
								through the shared interaction-layer contract.
							</p>
						</Sheet>
					</Section>
				</div>
			</div>
		</div>
	);
}
