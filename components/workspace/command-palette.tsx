"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Command } from "cmdk";
import {
	BookOpenIcon,
	CalendarCheck2Icon,
	Code2Icon,
	CompassIcon,
	CpuIcon,
	DumbbellIcon,
	FileUpIcon,
	MessageSquareIcon,
	NetworkIcon,
	PlusIcon,
	SearchIcon,
	SettingsIcon,
	SlidersHorizontalIcon,
	SparklesIcon,
	ZapIcon,
} from "lucide-react";
import { HostDialog } from "@/components/host-dialog";
import { SetupDialog } from "@/components/setup-dialog";
import {
	openModelPicker,
	selectedModelUnavailable,
	useModelSetup,
} from "@/components/setup-cta";
import { useSettingsDialog } from "@/components/settings/settings-dialog.tsx";
import { SessionStarter } from "@/components/start-session";
import { Kbd } from "@/components/ui/primitives";
import { formatBinding, kbdEventForAction, type ChatListItem } from "@/src/core";

interface PaletteCourse {
	courseId: string;
	title: string;
}

export interface OpenCommandPaletteDetail {
	mode?: "ask" | "all";
	initialQuery?: string;
}

const ITEM_CLASS =
	"lh-command-item flex cursor-pointer items-center gap-2.5 rounded-control px-2.5 py-2 text-sm text-foreground outline-none transition-colors aria-selected:bg-surface-hover aria-selected:text-ink-primary data-[selected=true]:bg-surface-hover data-[selected=true]:text-ink-primary";

const GROUP_HEADING_CLASS =
	"[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-ink-tertiary";

export function CommandPalette() {
	const router = useRouter();
	const { open: openSettings } = useSettingsDialog();
	const { catalog, configured, zeroKeys } = useModelSetup(false);
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [setupOpen, setSetupOpen] = useState(false);
	const [starting, setStarting] = useState(false);
	const [startError, setStartError] = useState<string | null>(null);
	const [chats, setChats] = useState<ChatListItem[]>([]);
	const [courses, setCourses] = useState<PaletteCourse[]>([]);

	const inputRef = useRef<HTMLInputElement>(null);
	const starterRef = useRef(new SessionStarter());
	const openRef = useRef(open);

	useEffect(() => {
		openRef.current = open;
	}, [open]);

	const loadSuggestions = useCallback(async () => {
		if (typeof fetch !== "function") return;
		try {
			const [chatsRes, curriculumRes] = await Promise.all([
				fetch("/api/chats", { cache: "no-store" }).catch(() => null),
				fetch("/api/curriculum", { cache: "no-store" }).catch(() => null),
			]);
			if (chatsRes?.ok) {
				const body = (await chatsRes.json().catch(() => null)) as { chats?: ChatListItem[] } | null;
				if (Array.isArray(body?.chats)) setChats(body.chats);
			}
			if (curriculumRes?.ok) {
				const body = (await curriculumRes.json().catch(() => null)) as {
					courses?: PaletteCourse[];
				} | null;
				if (Array.isArray(body?.courses)) setCourses(body.courses);
			}
		} catch {
			// Offline or test environment without backend
		}
	}, []);

	useEffect(() => {
		const kbdEvent = kbdEventForAction("open-command-palette");
		const onKbdOpen = () => {
			if (openRef.current) {
				setOpen(false);
				return;
			}
			setQuery("");
			setStartError(null);
			setOpen(true);
		};
		const onCustomOpen = (e: Event) => {
			const detail = (e as CustomEvent<OpenCommandPaletteDetail | undefined>).detail;
			setQuery(detail?.initialQuery ?? "");
			setStartError(null);
			setOpen(true);
		};
		window.addEventListener(kbdEvent, onKbdOpen);
		window.addEventListener("lh:open-command-palette", onCustomOpen);
		return () => {
			window.removeEventListener(kbdEvent, onKbdOpen);
			window.removeEventListener("lh:open-command-palette", onCustomOpen);
		};
	}, []);

	useEffect(() => {
		if (!open) return;
		void loadSuggestions();
	}, [open, loadSuggestions]);

	const closeAndRun = useCallback((fn: () => void) => {
		setOpen(false);
		fn();
	}, []);

	const quickStart = useCallback(
		async (kind?: "practice" | "free_explore") => {
			const trimmed = query.trim();
			if (!trimmed || starting) return;

			if (!configured || zeroKeys) {
				setOpen(false);
				setSetupOpen(true);
				return;
			}

			const strong = catalog?.slots.strong?.model;
			if (selectedModelUnavailable(catalog, strong ? `${strong.provider}:${strong.id}` : undefined)) {
				setOpen(false);
				openModelPicker();
				return;
			}

			setStarting(true);
			setStartError(null);
			try {
				const payload = {
					title: trimmed,
					...(kind ? { kind } : {}),
				} as Parameters<SessionStarter["start"]>[0];
				const target = await starterRef.current.start(
					payload,
					fetch,
					JSON.stringify(catalog?.slots.strong),
				);
				setOpen(false);
				router.push(target);
			} catch {
				setStartError("Could not start session. Try again or use a New Session page.");
			} finally {
				setStarting(false);
			}
		},
		[query, starting, configured, zeroKeys, catalog, router],
	);

	const trimmedQuery = query.trim();

	return (
		<>
			<HostDialog
				open={open}
				onClose={() => {
					setOpen(false);
					return "closed";
				}}
				aria-label="Command palette"
				initialFocusRef={inputRef}
				backdropProps={{
					"data-testid": "command-palette-backdrop",
					className:
						"fixed inset-0 z-50 flex items-start justify-center bg-background/60 px-4 pt-[14vh]",
				}}
				frame={
					<div
						data-testid="command-palette"
						className="settings-dialog-pop w-full max-w-xl overflow-hidden rounded-overlay border border-border-subtle bg-surface-elevated shadow-[var(--shadow-dialog)]"
						onClick={(e) => e.stopPropagation()}
					/>
				}
			>
				<Command label="Command palette" loop className="flex flex-col text-foreground">
					<div className="flex items-center gap-2.5 border-b border-border-subtle px-3.5 py-3">
						<SearchIcon className="size-4 shrink-0 text-ink-tertiary" strokeWidth={1.6} />
						<Command.Input
							ref={inputRef}
							value={query}
							onValueChange={(value) => {
								setQuery(value);
								if (startError) setStartError(null);
							}}
							placeholder="Jump to workspace, session, course, or type a topic to start…"
							data-testid="command-palette-input"
							className="h-7 min-w-0 flex-1 bg-transparent font-ui text-base text-ink-primary outline-none placeholder:text-ink-tertiary"
						/>
						<Kbd>Esc</Kbd>
					</div>

					{startError && (
						<div role="alert" className="border-b border-border-subtle bg-destructive/10 px-3.5 py-2 text-xs text-destructive">
							{startError}
						</div>
					)}

					<Command.List className="max-h-[55vh] overflow-y-auto p-2">
						<Command.Empty className="px-3 py-6 text-center text-xs text-ink-tertiary">
							No matching commands, sessions, or courses.
						</Command.Empty>

						{trimmedQuery.length > 0 && (
							<Command.Group heading="Quick Start Session" forceMount className={GROUP_HEADING_CLASS}>
								<Command.Item
									forceMount
									value={`quick-start:teach:${trimmedQuery}`}
									onSelect={() => void quickStart(undefined)}
									disabled={starting}
									className={ITEM_CLASS}
								>
									<SparklesIcon className="size-3.5 shrink-0 text-[var(--lh-accent)]" />
									<span className="min-w-0 flex-1 truncate">
										Start Teaching: <span className="font-medium">&ldquo;{trimmedQuery}&rdquo;</span>
									</span>
								</Command.Item>
								<Command.Item
									forceMount
									value={`quick-start:practice:${trimmedQuery}`}
									onSelect={() => void quickStart("practice")}
									disabled={starting}
									className={ITEM_CLASS}
								>
									<DumbbellIcon className="size-3.5 shrink-0 text-muted-foreground" />
									<span className="min-w-0 flex-1 truncate">
										Start Practice: <span className="font-medium">&ldquo;{trimmedQuery}&rdquo;</span>
									</span>
								</Command.Item>
								<Command.Item
									forceMount
									value={`quick-start:explore:${trimmedQuery}`}
									onSelect={() => void quickStart("free_explore")}
									disabled={starting}
									className={ITEM_CLASS}
								>
									<CompassIcon className="size-3.5 shrink-0 text-muted-foreground" />
									<span className="min-w-0 flex-1 truncate">
										Start Free Explore: <span className="font-medium">&ldquo;{trimmedQuery}&rdquo;</span>
									</span>
								</Command.Item>
							</Command.Group>
						)}

						<Command.Group heading="Workspaces" className={GROUP_HEADING_CLASS}>
							<Command.Item
								value="workspace:Today's Focus"
								keywords={["today", "home", "queue"]}
								onSelect={() => closeAndRun(() => router.push("/"))}
								className={ITEM_CLASS}
							>
								<CalendarCheck2Icon className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="flex-1 truncate">Today&apos;s Focus</span>
							</Command.Item>
							<Command.Item
								value="workspace:Courses & Syllabus"
								keywords={["courses", "syllabus", "curriculum", "chapters"]}
								onSelect={() => closeAndRun(() => router.push("/courses"))}
								className={ITEM_CLASS}
							>
								<BookOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="flex-1 truncate">Courses &amp; Syllabus</span>
							</Command.Item>
							<Command.Item
								value="workspace:Cognitive Graph"
								keywords={["graph", "knowledge", "map"]}
								onSelect={() => closeAndRun(() => router.push("/graph"))}
								className={ITEM_CLASS}
							>
								<NetworkIcon className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="flex-1 truncate">Cognitive Graph</span>
								<Kbd>{formatBinding("mod+g")}</Kbd>
							</Command.Item>
							<Command.Item
								value="workspace:Timed Recall Drills"
								keywords={["drills", "recall", "flashcards", "practice"]}
								onSelect={() => closeAndRun(() => router.push("/drills"))}
								className={ITEM_CLASS}
							>
								<ZapIcon className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="flex-1 truncate">Timed Recall Drills</span>
							</Command.Item>
							<Command.Item
								value="workspace:Code Defense"
								keywords={["code", "defense", "projects", "hotspots"]}
								onSelect={() => closeAndRun(() => router.push("/code"))}
								className={ITEM_CLASS}
							>
								<Code2Icon className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="flex-1 truncate">Code Defense</span>
							</Command.Item>
						</Command.Group>

						<Command.Group heading="Quick Actions" className={GROUP_HEADING_CLASS}>
							<Command.Item
								value="action:Import Syllabus"
								keywords={["import", "syllabus", "course", "upload"]}
								onSelect={() => closeAndRun(() => router.push("/courses?tab=import"))}
								className={ITEM_CLASS}
							>
								<FileUpIcon className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="flex-1 truncate">Import Syllabus</span>
							</Command.Item>
							<Command.Item
								value="action:New Teaching Session"
								keywords={["new", "session", "teach", "chat"]}
								onSelect={() => closeAndRun(() => router.push("/chat/new"))}
								className={ITEM_CLASS}
							>
								<PlusIcon className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="flex-1 truncate">New Teaching Session</span>
								<Kbd>{formatBinding("mod+n")}</Kbd>
							</Command.Item>
							<Command.Item
								value="action:New Practice Session"
								keywords={["new", "practice", "session"]}
								onSelect={() => closeAndRun(() => router.push("/chat/new?mode=practice"))}
								className={ITEM_CLASS}
							>
								<DumbbellIcon className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="flex-1 truncate">New Practice Session</span>
							</Command.Item>
							<Command.Item
								value="action:Open Settings"
								keywords={["settings", "preferences", "providers", "appearance"]}
								onSelect={() => closeAndRun(() => openSettings())}
								className={ITEM_CLASS}
							>
								<SettingsIcon className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="flex-1 truncate">Open Settings</span>
								<Kbd>{formatBinding("mod+,")}</Kbd>
							</Command.Item>
							<Command.Item
								value="action:Local Engine & Maintenance"
								keywords={["engine", "llama", "maintenance", "consolidation", "embeddings"]}
								onSelect={() => closeAndRun(() => openSettings("engine"))}
								className={ITEM_CLASS}
							>
								<CpuIcon className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="flex-1 truncate">Local Engine &amp; Maintenance</span>
							</Command.Item>
							<Command.Item
								value="action:Model Selector"
								keywords={["model", "selector", "picker", "llm"]}
								onSelect={() => closeAndRun(() => openModelPicker())}
								className={ITEM_CLASS}
							>
								<SlidersHorizontalIcon className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="flex-1 truncate">Model Selector</span>
								<Kbd>{formatBinding("mod+shift+m")}</Kbd>
							</Command.Item>
						</Command.Group>

						{courses.length > 0 && (
							<Command.Group heading="Courses" className={GROUP_HEADING_CLASS}>
								{courses.map((course) => (
									<Command.Item
										key={course.courseId}
										value={`course:${course.title}:${course.courseId}`}
										keywords={[course.title, course.courseId]}
										onSelect={() =>
											closeAndRun(() =>
												router.push(`/courses?course=${encodeURIComponent(course.courseId)}`),
											)
										}
										className={ITEM_CLASS}
									>
										<BookOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
										<span className="flex-1 truncate">{course.title}</span>
									</Command.Item>
								))}
							</Command.Group>
						)}

						{chats.length > 0 && (
							<Command.Group heading="Sessions" className={GROUP_HEADING_CLASS}>
								{chats.slice(0, 25).map((chat) => (
									<Command.Item
										key={chat.id}
										value={`session:${chat.title}:${chat.id}`}
										keywords={[chat.title, chat.kind ?? "teach"]}
										onSelect={() => closeAndRun(() => router.push(`/chat/${chat.id}`))}
										className={ITEM_CLASS}
									>
										{chat.kind === "practice" ? (
											<DumbbellIcon className="size-3.5 shrink-0 text-muted-foreground" />
										) : chat.kind === "code_defense" ? (
											<Code2Icon className="size-3.5 shrink-0 text-muted-foreground" />
										) : chat.kind === "free_explore" ? (
											<CompassIcon className="size-3.5 shrink-0 text-muted-foreground" />
										) : (
											<MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
										)}
										<span className="flex-1 truncate">{chat.title}</span>
										{chat.kind && chat.kind !== "teach" && (
											<span className="shrink-0 text-xs text-ink-tertiary">
												{chat.kind === "code_defense"
													? "Code"
													: chat.kind === "free_explore"
														? "Explore"
														: "Practice"}
											</span>
										)}
									</Command.Item>
								))}
							</Command.Group>
						)}
					</Command.List>
					<div
						aria-hidden="true"
						className="flex items-center justify-between gap-3 border-t border-border-subtle px-3.5 py-2 text-xs text-ink-tertiary"
					>
						<span className="flex items-center gap-1.5">
							<Kbd>↑</Kbd>
							<Kbd>↓</Kbd>
							Navigate
						</span>
						<span className="flex items-center gap-1.5">
							<Kbd>↵</Kbd>
							Select
						</span>
						<span className="flex items-center gap-1.5">
							<Kbd>Esc</Kbd>
							Close
						</span>
					</div>
				</Command>
			</HostDialog>

			<SetupDialog
				open={setupOpen}
				onClose={() => setSetupOpen(false)}
				onDone={() => setSetupOpen(false)}
			/>
		</>
	);
}
