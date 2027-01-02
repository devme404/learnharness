/**
 * Dtudy core public API additions (thin seam). Re-exported by ./index.ts.
 */

export * from "./learning-date.ts";
export * from "./learning-activity.ts";
export * from "./dtudy-sprint.ts";
export * from "./session-scope.ts";
export * from "./confidence-calibration.ts";
export * from "./dtudy-outline.ts";
export * from "./dtudy-outline-improvement.ts";
export * from "./dtudy-outline-versions.ts";
export * from "./dtudy-course-research.ts";
// Cognitive Harness 2.0 pure browser-safe helpers & types.
export {
	upgradeLegacyGraphNode,
	resolveTombstoneChain,
	resolveTombstoneTargets,
	collectRetiredNodeIds,
	foldSccEquivalenceCliques,
	validateGraphProposal,
	projectHypergraphView,
	type EquivalenceClique,
	type FoldedChain,
	type FoldedHypergraph,
	type GraphCiViolationCode,
	type GraphCiViolation,
	type GraphCiValidationResult,
	type GraphProposal,
	type TombstoneResolution,
	type ProjectedHypergraph,
	type UpgradeLegacyNodeDefaults,
} from "./hypergraph/index.ts";
export {
	createInitialDerivedNodeState,
	replayEpistemicState,
	replayEpistemicStateCached,
	readEpistemicEventsSnapshot,
	getEpistemicReplayCacheStats,
	resetEpistemicReplayCache,
	applyIncrementalEvent,
	computeCalibrationStats,
	isMasteryEvidenceEvent,
	MASTERY_EVIDENCE_VERSION,
	LEGACY_DRILL_EVENT_ID_PREFIX,
	VERIFIED_DRILL_EVENT_ID_PREFIX,
	createInitialMicroRepairState,
	isIndependentPassEvent,
	isMicroRepairErrorEvent,
	advanceMicroRepairState,
	mergeMicroRepairStates,
	nextBusinessDateStartMs,
	HIGH_CONFIDENCE_ERROR_THRESHOLD,
	MICRO_REPAIR_INTERVALS_DAYS,
	type IncrementalApplyOptions,
	type FireAncestorTarget,
	type EpistemicEventsSnapshot,
	type CachedEpistemicRevisions,
	type EpistemicReplayCacheStats,
	type CalibrationBucket,
	type CalibrationSummary,
	type CalibrationOptions,
} from "./epistemic/index.ts";
export {
	MIN_LAZY_WINDOW_DAYS,
	MAX_LAZY_WINDOW_DAYS,
	DEFAULT_LAZY_WINDOW_DAYS,
	isCourseSchedulable,
	upcomingMilestones,
	applySchedulePatch,
	computeLazyMaterializationWindow,
	groupChapters,
	buildChapterTimeline,
	DEFAULT_COURSE_MEMORY_POOL_ID,
	DEFAULT_COURSE_TARGET_RETENTION_BAND,
	courseDisplayTitle,
	isChapterCompleted,
	chaptersForCourse,
	courseProgress,
	resolveCurrentChapter,
	nextIncompleteChapter,
	firstIncompleteChapter,
	nextMilestone,
	type ChapterGroup,
	type ChapterTimelineEntry,
	type CourseProgress,
	type CurriculumOverviewData,
	type CurriculumState,
	type LazyWindowInput,
	type LazyWindowPlan,
	type PrerequisiteProbeTarget,
} from "./curriculum/index.ts";
export * from "./curriculum/chapter-state.ts";
export * from "./curriculum/chapter-progress.ts";
export * from "./diagnostic.ts";
export {
	parseCurriculumAction,
	applyCurriculumAction,
	assertValidCurriculumState,
	CurriculumActionError,
	type CurriculumAction,
	type CurriculumActionContext,
	type CurriculumActionFile,
	type CurriculumActionResult,
	type OutlineRevisionChapterInput,
} from "./curriculum/index.ts";
export {
	parseDateMs,
	formatIsoDate,
	normalizeDateOnly,
	distributeTargetDates,
	resolveCourseWindow,
	defaultWindow,
} from "./curriculum/index.ts";
export {
	externalCoverageEventId,
	buildExternalCoverageEvents,
	isChapterLectureCovered,
	isChapterLectureFollowed,
	projectEffectiveEpistemicEvents,
	resolveStoredLectureChoice,
	type ExternalCoverageEventInput,
	type LectureCoverageChoiceMode,
} from "./curriculum/index.ts";
export {
	parseSyllabusOutline,
	type ParsedSyllabusChapter,
	type ParsedSyllabusOutline,
} from "./curriculum/index.ts";
export {
	ENGLISH_STOP_WORDS,
	tokenizeMultilingual,
	createBm25Index,
	rankBm25,
	cosineSimilarity,
	rankByCosine,
	reciprocalRankFusion,
	fuseBm25AndVectorRankings,
	type TokenizeOptions,
	type Bm25Options,
	type Bm25Hit,
	type RankedCandidate,
	type RrfRankingInput,
	type RrfOptions,
	type RrfHit,
} from "./search/index.ts";
export * from "./scheduler/index.ts";
export * from "./assessment/index.ts";
export {
	formatCodeDefenseCliCommands,
	type CodeDefenseCliCommands,
	type FormatCodeDefenseCliCommandsOptions,
} from "./code-defense/cli-commands.ts";
