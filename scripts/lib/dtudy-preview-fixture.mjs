/**
 * Synthetic on-disk data for scripts/preview-dtudy.mjs.
 *
 * Everything here is generated from fixed templates and relative timestamps.
 * It never reads the repository's data/ directory, real credentials, or any
 * external service. The shape follows the app's current on-disk contracts:
 *   - 3 active courses and 105 natural chapters
 *   - 1 upcoming exam milestone
 *   - 1 unfinished teach session with answered checks (including a high
 *     confidence miss) and a dangling quiz
 *   - completed sessions (teach + practice)
 *   - due-review and high-confidence-miss epistemic events
 *   - 1 dated, materialized chapter whose unseen node triggers the external
 *     coverage prompt
 *   - a small connected knowledge graph with 3 birth-session clusters
 */

import fs from "node:fs";
import path from "node:path";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const SHANGHAI_OFFSET_MS = 8 * HOUR_MS;

export const PREVIEW_CHAT_ID = "chat_preview_open";
export const PREVIEW_FINISHED_CHAT_IDS = {
	prob: "chat_preview_finished_prob",
	signals: "chat_preview_finished_signals",
	algo: "chat_preview_finished_algo",
	practice: "chat_preview_finished_practice",
};
export const PREVIEW_MILESTONE_ID = "ms_preview_prob_midterm";
export const PREVIEW_EXTERNAL_CHAPTER_ID = "ch_preview_prob_006";

export const NODE_IDS = {
	probReview: "n_a10000000001",
	probRepair: "n_a10000000002",
	probBayes: "n_a10000000003",
	probIndependence: "n_a10000000004",
	probMarkov: "n_a10000000005",
	signalsConv: "n_b10000000001",
	signalsFourier: "n_b10000000002",
	signalsSampling: "n_b10000000003",
	signalsResponse: "n_b10000000004",
	signalsStability: "n_b10000000005",
	algoGraph: "n_c10000000001",
	algoDp: "n_c10000000002",
	algoInduction: "n_c10000000003",
	algoComplexity: "n_c10000000004",
	algoShortest: "n_c10000000005",
};

const CHAIN_IDS = {
	probBayesTotal: "arg_a10000000001",
	probRepair: "arg_a10000000002",
	probMarkov: "arg_a10000000003",
	signalsConv: "arg_b10000000001",
	signalsFourier: "arg_b10000000002",
	signalsSampling: "arg_b10000000003",
	algoShortest: "arg_c10000000001",
	algoGraph: "arg_c10000000002",
	algoDp: "arg_c10000000003",
};

function iso(ms) {
	return new Date(ms).toISOString();
}

function learningDateIso(ms) {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: "Asia/Shanghai",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(new Date(ms));
	const value = (type) => Number(parts.find((part) => part.type === type)?.value);
	const year = value("year");
	const month = String(value("month")).padStart(2, "0");
	const day = String(value("day")).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

function addLearningDays(nowMs, days) {
	const today = learningDateIso(nowMs);
	const [year, month, day] = today.split("-").map(Number);
	return learningDateIso(Date.UTC(year, month - 1, day) + days * DAY_MS + SHANGHAI_OFFSET_MS);
}

function writeJson(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(value, null, "\t")}\n`);
}

function writeJsonl(file, records) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + (records.length ? "\n" : ""));
}

function usage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function userMessage(id, text, timestamp) {
	return { id, role: "user", content: text, timestamp };
}

function assistantMessage(id, timestamp, content, stopReason = "stop") {
	return {
		id,
		role: "assistant",
		api: "openai-completions",
		provider: "fixture",
		model: "preview-model",
		usage: usage(),
		stopReason,
		timestamp,
		content,
	};
}

function toolResultMessage(id, timestamp, toolCallId, toolName, details, text = "Synthetic tool result.") {
	return {
		id,
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		details,
		isError: false,
		timestamp,
	};
}

function probeDoneCall(callId, assessment) {
	return {
		type: "toolCall",
		id: callId,
		name: "probe_done",
		arguments: { assessment },
	};
}

function quizCall({ nodeId, question, details, options, correctAnswer, explanation, callId }) {
	return {
		type: "toolCall",
		id: callId,
		name: "quiz",
		arguments: {
			type: "check",
			nodeId,
			question,
			...(details ? { details } : {}),
			options,
			correctAnswer,
			explanation,
		},
	};
}

function quizAnswerDetails({
	questionText,
	options,
	selectedIndex,
	correctIndex,
	correct,
	confidence,
	thinking,
	readingThinking,
	explanation,
	answeredAt,
}) {
	return {
		kind: "quiz",
		tool: "quiz",
		questionType: "check",
		questionText,
		dontKnow: false,
		options: options.map((option, index) => ({ index: index + 1, label: option.label })),
		optionOrder: Object.fromEntries(options.map((_, index) => [String.fromCharCode(65 + index), index + 1])),
		answers: [{
			index: selectedIndex + 1,
			label: options[selectedIndex].label,
			value: options[selectedIndex].value,
		}],
		correctIndices: [correctIndex + 1],
		correct,
		confidence,
		thinking,
		readingThinking,
		explanation,
		answeredAt,
	};
}

function scopedNode({ id, name, statement, courseId, chatId, nowMs, bearerEntity, kliType = "principle" }) {
	return {
		id,
		canonicalKey: name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, ""),
		name,
		statement,
		courseIds: [courseId],
		nodeRole: "concept",
		bearer: { kind: "abstract_formal", entity: bearerEntity },
		regime: ["standard"],
		corePolarity: "positive",
		kliType,
		repTags: ["symbolic"],
		surfaceTerms: [{ term: name, lang: "en", courseId }],
		aliases: [],
		provenance: [{ chatId, messageId: "" }],
		createdAt: iso(nowMs - 7 * DAY_MS),
	};
}

function epistemicEvent({
	eventId,
	timestampMs,
	courseId,
	nodeId,
	status,
	tierEvaluated,
	directAttempt = true,
	hintRung = 0,
	confidence,
	sourceKind = "teach_check",
	errorKind,
	regimeTag,
}) {
	return {
		eventId,
		timestamp: iso(timestampMs),
		courseId,
		memoryPoolId: "formal_derivation",
		sourceKind,
		nodeId,
		status,
		...(errorKind ? { errorKind } : {}),
		tierEvaluated,
		directAttempt,
		hintRung,
		...(confidence !== undefined ? { confidence } : {}),
		...(regimeTag ? { regimeTag } : {}),
	};
}

const COURSE_DEFS = [
	{
		courseId: "course_preview_prob",
		short: "prob",
		title: "Probability Theory",
		goal: "Build a reliable intuition for conditioning and random processes",
		total: 36,
		currentOrder: 3,
		titles: [
			"Sample Spaces and Events",
			"Counting and Combinatorics",
			"Conditional Probability",
			"Bayes' Theorem",
			"Independence",
			"Markov Chains",
			"Stationary Distributions",
			"Martingales",
			"Random Walks",
			"Poisson Processes",
			"Continuous Distributions",
			"Limit Theorems",
		],
		units: ["Foundations", "Conditioning", "Stochastic Processes", "Distributions", "Limit Theorems", "Review"],
	},
	{
		courseId: "course_preview_signals",
		short: "signals",
		title: "Signals and Systems",
		goal: "Connect time-domain operations with frequency-domain structure",
		total: 35,
		currentOrder: 4,
		titles: [
			"Continuous-Time Signals",
			"Linear Time-Invariant Systems",
			"Impulse Response",
			"Convolution",
			"Fourier Series",
			"Sampling",
			"Frequency Response",
			"Laplace Transform",
			"Z-Transform",
			"Filters",
			"Modulation",
			"State-Space Models",
		],
		units: ["Signals", "LTI Systems", "Fourier Methods", "Transforms", "Filtering", "Review"],
	},
	{
		courseId: "course_preview_algo",
		short: "algo",
		title: "Algorithms and Data Structures",
		goal: "Reason about correctness, growth rates, and tractable designs",
		total: 34,
		currentOrder: 2,
		titles: [
			"Asymptotic Analysis",
			"Graph Representations",
			"Breadth-First Search",
			"Depth-First Search",
			"Dynamic Programming",
			"Greedy Algorithms",
			"Shortest Paths",
			"Minimum Spanning Trees",
			"Balanced Trees",
			"Hashing",
			"Divide and Conquer",
			"Complexity Classes",
		],
		units: ["Analysis", "Graphs", "Algorithm Design", "Data Structures", "Complexity", "Review"],
	},
];

function buildChapters(nowMs) {
	const chapters = [];
	for (const course of COURSE_DEFS) {
		for (let order = 1; order <= course.total; order++) {
			const moduleIndex = Math.ceil(order / 6);
			const defaultTitle = course.titles[order - 1] ?? `${course.title} advanced topic ${order - course.titles.length}`;
			chapters.push({
				chapterId: `ch_preview_${course.short}_${String(order).padStart(3, "0")}`,
				courseId: course.courseId,
				order,
				title: defaultTitle,
				materializationStatus: "skeleton",
				nodeIds: [],
				estimatedMinutes: 30,
				groupTitle: `Unit ${moduleIndex} · ${course.units[moduleIndex - 1] ?? "Review and practice"}`,
			});
		}
	}
	const byId = new Map(chapters.map((chapter) => [chapter.chapterId, chapter]));
	const update = (chapterId, patch) => {
		Object.assign(byId.get(chapterId), patch);
	};

	update("ch_preview_prob_001", {
		title: "Sample Spaces and Events",
		materializationStatus: "materialized",
		completedAt: iso(nowMs - 40 * DAY_MS),
		estimatedMinutes: 45,
	});
	update("ch_preview_prob_002", {
		title: "Counting and Combinatorics",
		materializationStatus: "materialized",
		completedAt: iso(nowMs - 25 * DAY_MS),
		estimatedMinutes: 45,
	});
	update("ch_preview_prob_003", {
		title: "Conditional Probability",
		materializationStatus: "materialized",
		nodeIds: [NODE_IDS.probReview, NODE_IDS.probRepair],
		targetDate: learningDateIso(nowMs),
		estimatedMinutes: 30,
	});
	update("ch_preview_prob_004", {
		title: "Bayes' Theorem",
		materializationStatus: "materialized",
		externallyCoveredAt: iso(nowMs - DAY_MS),
		nodeIds: [NODE_IDS.probBayes, NODE_IDS.probIndependence],
		estimatedMinutes: 30,
	});
	update("ch_preview_prob_005", {
		title: "Independence",
		targetDate: addLearningDays(nowMs, -2),
		estimatedMinutes: 30,
	});
	update("ch_preview_prob_006", {
		title: "Markov Chains",
		materializationStatus: "materialized",
		nodeIds: [NODE_IDS.probMarkov],
		targetDate: addLearningDays(nowMs, 2),
		estimatedMinutes: 20,
	});
	update("ch_preview_prob_007", {
		title: "Stationary Distributions",
		targetDate: addLearningDays(nowMs, 6),
	});

	update("ch_preview_signals_001", {
		title: "Continuous-Time Signals",
		materializationStatus: "materialized",
		completedAt: iso(nowMs - 35 * DAY_MS),
		estimatedMinutes: 45,
	});
	update("ch_preview_signals_002", {
		title: "Linear Time-Invariant Systems",
		materializationStatus: "materialized",
		completedAt: iso(nowMs - 18 * DAY_MS),
		estimatedMinutes: 45,
	});
	update("ch_preview_signals_003", {
		title: "Impulse Response",
		materializationStatus: "materialized",
		nodeIds: [NODE_IDS.signalsResponse],
		estimatedMinutes: 25,
	});
	update("ch_preview_signals_004", {
		title: "Convolution",
		materializationStatus: "materialized",
		nodeIds: [NODE_IDS.signalsConv],
		targetDate: learningDateIso(nowMs),
		estimatedMinutes: 25,
	});
	update("ch_preview_signals_005", {
		title: "Fourier Series",
		materializationStatus: "materialized",
		nodeIds: [NODE_IDS.signalsFourier],
		estimatedMinutes: 20,
	});
	update("ch_preview_signals_006", {
		title: "Sampling",
		materializationStatus: "materialized",
		nodeIds: [NODE_IDS.signalsSampling],
		estimatedMinutes: 20,
	});
	update("ch_preview_signals_007", {
		title: "Frequency Response",
		materializationStatus: "materialized",
		nodeIds: [NODE_IDS.signalsStability],
		targetDate: addLearningDays(nowMs, 4),
		estimatedMinutes: 25,
	});

	update("ch_preview_algo_001", {
		title: "Asymptotic Analysis",
		materializationStatus: "materialized",
		completedAt: iso(nowMs - 30 * DAY_MS),
		estimatedMinutes: 40,
	});
	update("ch_preview_algo_002", {
		title: "Graph Representations",
		materializationStatus: "materialized",
		nodeIds: [NODE_IDS.algoGraph, NODE_IDS.algoComplexity],
		targetDate: learningDateIso(nowMs),
		estimatedMinutes: 30,
	});
	update("ch_preview_algo_003", {
		title: "Breadth-First Search",
		materializationStatus: "materialized",
		nodeIds: [NODE_IDS.algoShortest],
		estimatedMinutes: 25,
	});
	update("ch_preview_algo_004", {
		title: "Dynamic Programming",
		materializationStatus: "materialized",
		nodeIds: [NODE_IDS.algoDp],
		estimatedMinutes: 20,
	});
	update("ch_preview_algo_005", {
		title: "Induction and Correctness",
		materializationStatus: "materialized",
		nodeIds: [NODE_IDS.algoInduction],
		estimatedMinutes: 25,
	});
	return chapters;
}

function buildCourses(nowMs) {
	const termStart = addLearningDays(nowMs, -45);
	const termEnd = addLearningDays(nowMs, 120);
	const courses = COURSE_DEFS.map((course) => ({
		courseId: course.courseId,
		termId: "term_preview_current",
		title: course.title,
		goal: course.goal,
		currentChapterId: `ch_preview_${course.short}_${String(course.currentOrder).padStart(3, "0")}`,
		memoryPoolId: "formal_derivation",
		lifecycle: "active",
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: ["exam"] },
		targetRetentionBand: [0.8, 0.9],
		dailyWeight: 1,
	}));
	return { term: { termId: "term_preview_current", name: "Current Term", startDate: termStart, endDate: termEnd, active: true, dailyBudgetMinutes: 120 }, courses };
}

function buildGraph(nowMs) {
	const nodes = [
		scopedNode({
			id: NODE_IDS.probReview,
			name: "Law of Total Probability",
			statement: "The probability of an event equals the sum of its probabilities over a partition of the sample space.",
			courseId: "course_preview_prob",
			chatId: PREVIEW_FINISHED_CHAT_IDS.prob,
			nowMs,
			bearerEntity: "probability_space",
		}),
		scopedNode({
			id: NODE_IDS.probRepair,
			name: "Conditional Independence",
			statement: "Events A and B are conditionally independent given C when conditioning on C leaves their joint probability unchanged.",
			courseId: "course_preview_prob",
			chatId: PREVIEW_FINISHED_CHAT_IDS.prob,
			nowMs,
			bearerEntity: "probability_space",
		}),
		scopedNode({
			id: NODE_IDS.probBayes,
			name: "Bayes' Theorem",
			statement: "The posterior probability of a hypothesis is proportional to its prior probability times its likelihood.",
			courseId: "course_preview_prob",
			chatId: PREVIEW_FINISHED_CHAT_IDS.prob,
			nowMs,
			bearerEntity: "probability_space",
		}),
		scopedNode({
			id: NODE_IDS.probIndependence,
			name: "Independence",
			statement: "Events are independent when their joint probability equals the product of their marginal probabilities.",
			courseId: "course_preview_prob",
			chatId: PREVIEW_FINISHED_CHAT_IDS.prob,
			nowMs,
			bearerEntity: "probability_space",
		}),
		scopedNode({
			id: NODE_IDS.probMarkov,
			name: "Markov Property",
			statement: "A stochastic process has the Markov property when its future depends on the present state alone.",
			courseId: "course_preview_prob",
			chatId: PREVIEW_FINISHED_CHAT_IDS.prob,
			nowMs,
			bearerEntity: "stochastic_process",
		}),
		scopedNode({
			id: NODE_IDS.signalsConv,
			name: "Convolution",
			statement: "The output of a linear time-invariant system is the convolution of its input with its impulse response.",
			courseId: "course_preview_signals",
			chatId: PREVIEW_FINISHED_CHAT_IDS.signals,
			nowMs,
			bearerEntity: "lti_system",
		}),
		scopedNode({
			id: NODE_IDS.signalsFourier,
			name: "Fourier Series",
			statement: "A periodic signal can be represented as a sum of harmonically related sinusoids.",
			courseId: "course_preview_signals",
			chatId: PREVIEW_FINISHED_CHAT_IDS.signals,
			nowMs,
			bearerEntity: "periodic_signal",
		}),
		scopedNode({
			id: NODE_IDS.signalsSampling,
			name: "Nyquist Sampling",
			statement: "A band-limited signal is fully determined by samples taken faster than twice its highest frequency.",
			courseId: "course_preview_signals",
			chatId: PREVIEW_FINISHED_CHAT_IDS.signals,
			nowMs,
			bearerEntity: "sampled_signal",
		}),
		scopedNode({
			id: NODE_IDS.signalsResponse,
			name: "Impulse Response",
			statement: "An impulse response completely characterizes a linear time-invariant system.",
			courseId: "course_preview_signals",
			chatId: PREVIEW_FINISHED_CHAT_IDS.signals,
			nowMs,
			bearerEntity: "lti_system",
		}),
		scopedNode({
			id: NODE_IDS.signalsStability,
			name: "BIBO Stability",
			statement: "A system is bounded-input bounded-output stable when every bounded input produces a bounded output.",
			courseId: "course_preview_signals",
			chatId: PREVIEW_FINISHED_CHAT_IDS.signals,
			nowMs,
			bearerEntity: "lti_system",
		}),
		scopedNode({
			id: NODE_IDS.algoGraph,
			name: "Graph Traversal",
			statement: "Graph traversal visits each reachable vertex in a systematic order without repetition.",
			courseId: "course_preview_algo",
			chatId: PREVIEW_FINISHED_CHAT_IDS.algo,
			nowMs,
			bearerEntity: "graph",
		}),
		scopedNode({
			id: NODE_IDS.algoDp,
			name: "Optimal Substructure",
			statement: "A problem has optimal substructure when its optimal solution is built from optimal solutions to subproblems.",
			courseId: "course_preview_algo",
			chatId: PREVIEW_FINISHED_CHAT_IDS.algo,
			nowMs,
			bearerEntity: "optimization_problem",
		}),
		scopedNode({
			id: NODE_IDS.algoInduction,
			name: "Structural Induction",
			statement: "Structural induction proves a property for all recursively defined objects from its base cases and constructors.",
			courseId: "course_preview_algo",
			chatId: PREVIEW_FINISHED_CHAT_IDS.algo,
			nowMs,
			bearerEntity: "recursive_structure",
		}),
		scopedNode({
			id: NODE_IDS.algoComplexity,
			name: "Asymptotic Complexity",
			statement: "Asymptotic notation describes growth rates up to constant factors.",
			courseId: "course_preview_algo",
			chatId: PREVIEW_FINISHED_CHAT_IDS.algo,
			nowMs,
			bearerEntity: "algorithm",
		}),
		scopedNode({
			id: NODE_IDS.algoShortest,
			name: "Shortest Path Relaxation",
			statement: "A shortest-path algorithm relaxes an edge when the path through its source improves the destination distance.",
			courseId: "course_preview_algo",
			chatId: PREVIEW_FINISHED_CHAT_IDS.algo,
			nowMs,
			bearerEntity: "weighted_graph",
		}),
	];
	const chain = (id, premises, conclusion, chatId) => ({
		id,
		premises,
		conclusion,
		createdAt: iso(nowMs - 6 * DAY_MS),
		provenance: [{ chatId, messageId: "" }],
	});
	const chains = [
		chain(CHAIN_IDS.probBayesTotal, [NODE_IDS.probBayes], NODE_IDS.probReview, PREVIEW_FINISHED_CHAT_IDS.prob),
		chain(CHAIN_IDS.probRepair, [NODE_IDS.probIndependence, NODE_IDS.probReview], NODE_IDS.probRepair, PREVIEW_FINISHED_CHAT_IDS.prob),
		chain(CHAIN_IDS.probMarkov, [NODE_IDS.probReview], NODE_IDS.probMarkov, PREVIEW_FINISHED_CHAT_IDS.prob),
		chain(CHAIN_IDS.signalsConv, [NODE_IDS.signalsResponse], NODE_IDS.signalsConv, PREVIEW_FINISHED_CHAT_IDS.signals),
		chain(CHAIN_IDS.signalsFourier, [NODE_IDS.signalsConv, NODE_IDS.signalsStability], NODE_IDS.signalsFourier, PREVIEW_FINISHED_CHAT_IDS.signals),
		chain(CHAIN_IDS.signalsSampling, [NODE_IDS.signalsResponse, NODE_IDS.signalsStability], NODE_IDS.signalsSampling, PREVIEW_FINISHED_CHAT_IDS.signals),
		chain(CHAIN_IDS.algoShortest, [NODE_IDS.algoGraph], NODE_IDS.algoShortest, PREVIEW_FINISHED_CHAT_IDS.algo),
		chain(CHAIN_IDS.algoGraph, [NODE_IDS.algoComplexity], NODE_IDS.algoGraph, PREVIEW_FINISHED_CHAT_IDS.algo),
		chain(CHAIN_IDS.algoDp, [NODE_IDS.algoInduction, NODE_IDS.algoGraph], NODE_IDS.algoDp, PREVIEW_FINISHED_CHAT_IDS.algo),
	];
	const positions = {};
	const layoutCluster = (ids, cx, cy, radius) => {
		ids.forEach((id, index) => {
			const angle = (index / ids.length) * Math.PI * 2 - Math.PI / 2;
			positions[id] = {
				x: Math.round((cx + Math.cos(angle) * radius) * 100) / 100,
				y: Math.round((cy + Math.sin(angle) * radius) * 100) / 100,
			};
		});
	};
	layoutCluster(
		[NODE_IDS.probReview, NODE_IDS.probRepair, NODE_IDS.probBayes, NODE_IDS.probIndependence, NODE_IDS.probMarkov],
		-230,
		-70,
		125,
	);
	layoutCluster(
		[NODE_IDS.signalsConv, NODE_IDS.signalsFourier, NODE_IDS.signalsSampling, NODE_IDS.signalsResponse, NODE_IDS.signalsStability],
		230,
		-70,
		125,
	);
	layoutCluster(
		[NODE_IDS.algoGraph, NODE_IDS.algoDp, NODE_IDS.algoInduction, NODE_IDS.algoComplexity, NODE_IDS.algoShortest],
		0,
		185,
		125,
	);
	const midpoint = (ids) => ({
		x: Math.round((ids.reduce((sum, id) => sum + positions[id].x, 0) / ids.length) * 100) / 100,
		y: Math.round((ids.reduce((sum, id) => sum + positions[id].y, 0) / ids.length) * 100) / 100,
	});
	positions[CHAIN_IDS.probRepair] = midpoint([NODE_IDS.probIndependence, NODE_IDS.probReview, NODE_IDS.probRepair]);
	positions[CHAIN_IDS.signalsFourier] = midpoint([NODE_IDS.signalsConv, NODE_IDS.signalsStability, NODE_IDS.signalsFourier]);
	positions[CHAIN_IDS.algoDp] = midpoint([NODE_IDS.algoInduction, NODE_IDS.algoGraph, NODE_IDS.algoDp]);
	return { nodes, chains, positions };
}

function buildEvents(nowMs) {
	return [
		epistemicEvent({
			eventId: `chat_preview_finished_prob:call_preview_review:${NODE_IDS.probReview}`,
			timestampMs: nowMs - 10 * DAY_MS,
			courseId: "course_preview_prob",
			nodeId: NODE_IDS.probReview,
			status: "demonstrated",
			tierEvaluated: 1,
			confidence: 0.9,
			regimeTag: "discrete",
		}),
		epistemicEvent({
			eventId: `chat_preview_finished_prob:call_preview_repair_initial:${NODE_IDS.probRepair}`,
			timestampMs: nowMs - 12 * DAY_MS,
			courseId: "course_preview_prob",
			nodeId: NODE_IDS.probRepair,
			status: "demonstrated",
			tierEvaluated: 1,
			confidence: 0.9,
			regimeTag: "discrete",
		}),
		epistemicEvent({
			eventId: `chat_preview_open:call_preview_miss:${NODE_IDS.probRepair}`,
			timestampMs: nowMs - 2 * HOUR_MS,
			courseId: "course_preview_prob",
			nodeId: NODE_IDS.probRepair,
			status: "failed",
			errorKind: "structural",
			tierEvaluated: 1,
			confidence: 0.95,
			regimeTag: "discrete",
		}),
		epistemicEvent({
			eventId: `chat_preview_finished_prob:call_preview_bayes:${NODE_IDS.probBayes}`,
			timestampMs: nowMs - 6 * HOUR_MS,
			courseId: "course_preview_prob",
			nodeId: NODE_IDS.probBayes,
			status: "demonstrated",
			tierEvaluated: 2,
			confidence: 0.9,
		}),
		epistemicEvent({
			eventId: `chat_preview_finished_prob:call_preview_independence:${NODE_IDS.probIndependence}`,
			timestampMs: nowMs - 4 * HOUR_MS,
			courseId: "course_preview_prob",
			nodeId: NODE_IDS.probIndependence,
			status: "demonstrated",
			tierEvaluated: 2,
			confidence: 0.85,
		}),
		epistemicEvent({
			eventId: `chat_preview_finished_signals:call_preview_conv:${NODE_IDS.signalsConv}`,
			timestampMs: nowMs - 8 * DAY_MS,
			courseId: "course_preview_signals",
			nodeId: NODE_IDS.signalsConv,
			status: "demonstrated",
			tierEvaluated: 0,
			confidence: 0.8,
			regimeTag: "continuous_time",
		}),
		epistemicEvent({
			eventId: `chat_preview_finished_signals:call_preview_response:${NODE_IDS.signalsResponse}`,
			timestampMs: nowMs - 6 * HOUR_MS,
			courseId: "course_preview_signals",
			nodeId: NODE_IDS.signalsResponse,
			status: "demonstrated",
			tierEvaluated: 2,
			confidence: 0.88,
		}),
		epistemicEvent({
			eventId: `chat_preview_finished_signals:call_preview_stability:${NODE_IDS.signalsStability}`,
			timestampMs: nowMs - 5 * HOUR_MS,
			courseId: "course_preview_signals",
			nodeId: NODE_IDS.signalsStability,
			status: "demonstrated",
			tierEvaluated: 2,
			confidence: 0.9,
		}),
		epistemicEvent({
			eventId: `chat_preview_finished_algo:call_preview_graph:${NODE_IDS.algoGraph}`,
			timestampMs: nowMs - 5 * HOUR_MS,
			courseId: "course_preview_algo",
			nodeId: NODE_IDS.algoGraph,
			status: "demonstrated",
			tierEvaluated: 2,
			confidence: 0.86,
		}),
		epistemicEvent({
			eventId: `chat_preview_finished_algo:call_preview_complexity:${NODE_IDS.algoComplexity}`,
			timestampMs: nowMs - 4 * HOUR_MS,
			courseId: "course_preview_algo",
			nodeId: NODE_IDS.algoComplexity,
			status: "demonstrated",
			tierEvaluated: 2,
			confidence: 0.88,
		}),
		epistemicEvent({
			eventId: `chat_preview_finished_algo:call_preview_shortest:${NODE_IDS.algoShortest}`,
			timestampMs: nowMs - 3 * HOUR_MS,
			courseId: "course_preview_algo",
			nodeId: NODE_IDS.algoShortest,
			status: "demonstrated",
			tierEvaluated: 2,
			confidence: 0.82,
		}),
		epistemicEvent({
			eventId: `chat_preview_finished_algo:call_preview_induction:${NODE_IDS.algoInduction}`,
			timestampMs: nowMs - 7 * HOUR_MS,
			courseId: "course_preview_algo",
			nodeId: NODE_IDS.algoInduction,
			status: "demonstrated",
			tierEvaluated: 2,
			confidence: 0.84,
		}),
	];
}

function buildChats(nowMs) {
	const optionsA = [
		{ label: "A and B are independent", value: "independent" },
		{ label: "A and B are mutually exclusive", value: "exclusive" },
	];
	const questionA = "If P(A | B) = P(A), what does that imply about A and B?";
	const explanationA = "P(A | B) = P(A) means conditioning on B does not change the probability of A, which is independence.";
	const detailsA = "Assume P(A) > 0 and P(B) > 0.";
	const correctCall = quizCall({
		callId: "call_preview_correct",
		nodeId: NODE_IDS.probReview,
		question: questionA,
		details: detailsA,
		options: optionsA,
		correctAnswer: "independent",
		explanation: explanationA,
	});
	const correctResult = quizAnswerDetails({
		questionText: questionA,
		options: optionsA,
		selectedIndex: 0,
		correctIndex: 0,
		correct: true,
		confidence: 90,
		thinking: "Conditioning on B would not change A if they are independent.",
		readingThinking: "I need to separate independence from mutual exclusivity.",
		explanation: explanationA,
		answeredAt: iso(nowMs - 138 * 60_000),
	});
	const optionsB = [
		{ label: "0.3", value: "0.3" },
		{ label: "0.42", value: "0.42" },
	];
	const questionB = "A factory line has P(A) = 0.6 and P(B | A) = 0.7. What is P(A and B)?";
	const explanationB = "By the product rule, P(A and B) = P(B | A) P(A) = 0.7 × 0.6 = 0.42.";
	const detailsB = "Use the definition of conditional probability.";
	const missCall = quizCall({
		callId: "call_preview_miss",
		nodeId: NODE_IDS.probRepair,
		question: questionB,
		details: detailsB,
		options: optionsB,
		correctAnswer: "0.42",
		explanation: explanationB,
	});
	const missResult = quizAnswerDetails({
		questionText: questionB,
		options: optionsB,
		selectedIndex: 0,
		correctIndex: 1,
		correct: false,
		confidence: 95,
		thinking: "I multiplied the marginals instead of using the conditional probability.",
		readingThinking: "A conditional probability can be larger than the marginal.",
		explanation: explanationB,
		answeredAt: iso(nowMs - 2 * HOUR_MS),
	});
	const optionsC = [
		{ label: "P(A) P(B)", value: "product" },
		{ label: "P(A) + P(B)", value: "sum" },
	];
	const questionC = "When A and B are independent, which expression equals P(A and B)?";
	const pendingCall = quizCall({
		callId: "call_preview_pending",
		nodeId: NODE_IDS.probRepair,
		question: questionC,
		details: "Choose the expression that follows from the definition of independence.",
		options: optionsC,
		correctAnswer: "product",
		explanation: "Independence means the joint probability factors into the product of the marginals.",
	});
	const openChat = {
		version: 3,
		id: PREVIEW_CHAT_ID,
		title: "Conditional probability and independence",
		createdAt: iso(nowMs - 160 * 60_000),
		updatedAt: iso(nowMs - 65 * 60_000),
		learningContext: {
			courseId: "course_preview_prob",
			chapterId: "ch_preview_prob_003",
			source: "chapter",
			targetNodeIds: [NODE_IDS.probReview, NODE_IDS.probRepair],
			goal: "Tell conditioning and independence apart",
		},
		messages: [
			userMessage("msg_preview_open_user_1", "I want to understand how conditioning changes independence.", nowMs - 159 * 60_000),
			assistantMessage(
				"msg_preview_open_probe",
				nowMs - 158 * 60_000,
				[
					{ type: "text", text: "Let's check what you already know about conditional probability." },
					probeDoneCall("call_preview_probe_done", {
						strands: [{
							strand: "Conditional probability",
							assessment: "Can define P(A | B), but confuses independence with mutual exclusivity.",
						}],
						summary: "Ready to connect conditioning with independence.",
					}),
				],
				"toolUse",
			),
			toolResultMessage("msg_preview_open_probe_result", nowMs - 158 * 60_000, "call_preview_probe_done", "probe_done", { ok: true }, "Assessment recorded."),
			assistantMessage(
				"msg_preview_open_explain",
				nowMs - 150 * 60_000,
				[{
					type: "text",
					text: "Conditioning on B rescales the sample space to B. Independence asks whether that rescaling leaves the probability of A unchanged, which is different from asking whether A and B can happen together.",
				}],
			),
			assistantMessage("msg_preview_open_check_1", nowMs - 140 * 60_000, [correctCall], "toolUse"),
			toolResultMessage("msg_preview_open_check_1_answer", nowMs - 138 * 60_000, "call_preview_correct", "quiz", correctResult),
			userMessage("msg_preview_open_user_2", "I think independence means they cannot happen together.", nowMs - 130 * 60_000),
			assistantMessage("msg_preview_open_check_2", nowMs - 125 * 60_000, [missCall], "toolUse"),
			toolResultMessage("msg_preview_open_check_2_answer", nowMs - 2 * HOUR_MS, "call_preview_miss", "quiz", missResult),
			assistantMessage(
				"msg_preview_open_pending",
				nowMs - 65 * 60_000,
				[
					{ type: "text", text: "Let's check one more expression before moving on." },
					pendingCall,
				],
				"toolUse",
			),
		],
	};

	const makeFinishedTeach = ({ id, title, createdAt, completedAt, chatIdPrefix, teachingText, quizNodeId }) => {
		const nodeId = quizNodeId;
		const qOptions = [
			{ label: "It stays the same", value: "same" },
			{ label: "It always doubles", value: "double" },
		];
		const question = "How does conditioning change the sample space?";
		const explanation = "Conditioning restricts the sample space to the event being conditioned on.";
		const call = quizCall({
			callId: `${chatIdPrefix}_quiz`,
			nodeId,
			question,
			options: qOptions,
			correctAnswer: "same",
			explanation,
		});
		return {
			version: 3,
			id,
			title,
			createdAt: iso(createdAt),
			updatedAt: iso(completedAt),
			completedAt: iso(completedAt),
			learningContext: {
				courseId: nodeId === NODE_IDS.algoGraph ? "course_preview_algo" : nodeId === NODE_IDS.signalsConv ? "course_preview_signals" : "course_preview_prob",
				chapterId: nodeId === NODE_IDS.algoGraph ? "ch_preview_algo_002" : nodeId === NODE_IDS.signalsConv ? "ch_preview_signals_004" : "ch_preview_prob_003",
				source: "chapter",
				targetNodeIds: [nodeId],
			},
			messages: [
				userMessage(`${chatIdPrefix}_u1`, `Help me understand ${title.toLowerCase()}.`, createdAt),
				assistantMessage(
					`${chatIdPrefix}_probe`,
					createdAt + 60_000,
					[
						{ type: "text", text: "Let's establish a baseline first." },
						probeDoneCall(`${chatIdPrefix}_probe_done`, {
							strands: [{ strand: title, assessment: "Ready for a short explanation and check." }],
							summary: "Start with one concrete example.",
						}),
					],
					"toolUse",
				),
				toolResultMessage(`${chatIdPrefix}_probe_result`, createdAt + 60_000, `${chatIdPrefix}_probe_done`, "probe_done", { ok: true }, "Assessment recorded."),
				assistantMessage(`${chatIdPrefix}_prose`, createdAt + 120_000, [{ type: "text", text: teachingText }]),
				assistantMessage(`${chatIdPrefix}_quiz_pose`, createdAt + 180_000, [call], "toolUse"),
				toolResultMessage(
					`${chatIdPrefix}_quiz_answer`,
					createdAt + 210_000,
					`${chatIdPrefix}_quiz`,
					"quiz",
					quizAnswerDetails({
						questionText: question,
						options: qOptions,
						selectedIndex: 0,
						correctIndex: 0,
						correct: true,
						confidence: 85,
						thinking: "The conditioning event narrows the possibilities.",
						explanation,
						answeredAt: iso(createdAt + 210_000),
					}),
				),
			],
		};
	};

	const finishedProb = makeFinishedTeach({
		id: PREVIEW_FINISHED_CHAT_IDS.prob,
		title: "Conditioning and Bayes",
		createdAt: nowMs - 3 * DAY_MS,
		completedAt: nowMs - 2 * DAY_MS,
		chatIdPrefix: "preview_prob",
		teachingText: "Bayes' theorem updates a prior probability with the likelihood of the observed evidence.",
		quizNodeId: NODE_IDS.probBayes,
	});
	const finishedSignals = makeFinishedTeach({
		id: PREVIEW_FINISHED_CHAT_IDS.signals,
		title: "Convolution intuition",
		createdAt: nowMs - 4 * DAY_MS,
		completedAt: nowMs - 3 * DAY_MS,
		chatIdPrefix: "preview_signals",
		teachingText: "Convolution combines an input signal with a system's impulse response by shifting, scaling, and summing.",
		quizNodeId: NODE_IDS.signalsConv,
	});
	const finishedAlgo = makeFinishedTeach({
		id: PREVIEW_FINISHED_CHAT_IDS.algo,
		title: "Graph traversal patterns",
		createdAt: nowMs - 5 * DAY_MS,
		completedAt: nowMs - 4 * DAY_MS,
		chatIdPrefix: "preview_algo",
		teachingText: "Breadth-first search explores a graph layer by layer, while depth-first search follows a branch as far as possible.",
		quizNodeId: NODE_IDS.algoGraph,
	});
	const practiceCall = {
		type: "toolCall",
		id: "call_preview_problem",
		name: "problem",
		arguments: {
			statement: "For independent events A and B with P(A) = 0.5 and P(B) = 0.4, compute P(A and B).",
			mode: "recall",
			modelSolution: "Independence gives P(A and B) = P(A) P(B) = 0.5 × 0.4 = 0.2.",
		},
	};
	const concludeCall = {
		type: "toolCall",
		id: "call_preview_conclude",
		name: "conclude",
		arguments: {
			outcome: "solvedWithHints",
			verdict: "Applied the product rule after one cue.",
			rung: "R1",
			missClass: "cue",
		},
	};
	const finishedPractice = {
		version: 3,
		id: PREVIEW_FINISHED_CHAT_IDS.practice,
		kind: "practice",
		title: "Practice: conditional probability",
		createdAt: iso(nowMs - 6 * DAY_MS),
		updatedAt: iso(nowMs - 5 * DAY_MS),
		completedAt: iso(nowMs - 5 * DAY_MS),
		learningContext: {
			courseId: "course_preview_prob",
			chapterId: "ch_preview_prob_003",
			source: "chapter",
			targetNodeIds: [NODE_IDS.probIndependence],
		},
		messages: [
			assistantMessage("msg_preview_practice_problem", nowMs - 6 * DAY_MS, [practiceCall], "toolUse"),
			toolResultMessage("msg_preview_practice_problem_ack", nowMs - 6 * DAY_MS, "call_preview_problem", "problem", { ok: true }),
			{
				id: "msg_preview_practice_thinking",
				role: "custom",
				customType: "practice-thinking",
				content: "Your thinking:\nMultiply the two probabilities when events are independent.",
				display: true,
				details: { problemCallId: "call_preview_problem", text: "Multiply the two probabilities when events are independent." },
				timestamp: nowMs - 6 * DAY_MS + 60_000,
			},
			assistantMessage("msg_preview_practice_conclude", nowMs - 6 * DAY_MS + 120_000, [concludeCall], "toolUse"),
			toolResultMessage("msg_preview_practice_conclude_ack", nowMs - 6 * DAY_MS + 120_000, "call_preview_conclude", "conclude", { ok: true }),
		],
	};
	return [openChat, finishedProb, finishedSignals, finishedAlgo, finishedPractice];
}

export function writePopulatedFixture({ dataDir, authFile, nowMs = Date.now() }) {
	fs.mkdirSync(dataDir, { recursive: true });
	fs.mkdirSync(path.dirname(authFile), { recursive: true });
	fs.writeFileSync(authFile, `${JSON.stringify({ OPENAI_API_KEY: "preview-fixture-not-a-real-key" }, null, 2)}\n`, { mode: 0o600 });

	const { term, courses } = buildCourses(nowMs);
	const chapters = buildChapters(nowMs);
	const milestones = [{
		milestoneId: PREVIEW_MILESTONE_ID,
		courseId: "course_preview_prob",
		title: "Probability Midterm",
		kind: "exam",
		dueDate: iso(nowMs + 3 * DAY_MS),
		chapterIds: ["ch_preview_prob_003", "ch_preview_prob_004", PREVIEW_EXTERNAL_CHAPTER_ID],
		nodeIds: [NODE_IDS.probReview, NODE_IDS.probRepair, NODE_IDS.probMarkov],
		targetRetention: 0.85,
		closedBookRecommended: true,
	}];
	writeJson(path.join(dataDir, "curriculum", "terms.json"), { terms: [term] });
	writeJson(path.join(dataDir, "curriculum", "courses.json"), {
		courses,
		chapters,
		milestones,
		deferredNodeIdsByCourse: {},
	});
	writeJson(path.join(dataDir, "curriculum", "constraints.json"), { constraints: [], patches: [] });

	const graph = buildGraph(nowMs);
	writeJsonl(path.join(dataDir, "graph", "nodes.jsonl"), graph.nodes);
	writeJsonl(path.join(dataDir, "graph", "chains.jsonl"), graph.chains);
	writeJsonl(
		path.join(dataDir, "graph", "sessions.jsonl"),
		Object.values(PREVIEW_FINISHED_CHAT_IDS).map((chatId) => ({ chatId, foldedAt: iso(nowMs - DAY_MS) })),
	);
	writeJson(path.join(dataDir, "graph", "positions.json"), {
		positions: graph.positions,
		updatedAt: iso(nowMs),
	});
	writeJson(path.join(dataDir, "graph", "sources.json"), {});

	writeJsonl(path.join(dataDir, "epistemic", "events.jsonl"), buildEvents(nowMs));
	fs.mkdirSync(path.join(dataDir, "epistemic"), { recursive: true });
	fs.writeFileSync(path.join(dataDir, "epistemic", "error-log.jsonl"), "");

	const chats = buildChats(nowMs);
	for (const chat of chats) {
		writeJson(path.join(dataDir, "chats", `${chat.id}.json`), chat);
	}

	const modelSlot = { model: { provider: "openai", id: "gpt-4o-mini" }, thinkingLevel: "off" };
	writeJson(path.join(dataDir, "settings.json"), {
		version: 1,
		models: { strong: modelSlot, cheap: modelSlot, vision: modelSlot },
		graph: { enabled: true, rendering: true },
	});

	return {
		fixture: "populated",
		dataDir,
		courseCount: courses.length,
		chapterCount: chapters.length,
		chatCount: chats.length,
		openChatId: PREVIEW_CHAT_ID,
		finishedChatCount: chats.filter((chat) => chat.completedAt).length,
		upcomingExamTitle: "Probability Midterm",
		pendingExternalChapterId: PREVIEW_EXTERNAL_CHAPTER_ID,
		graphNodeCount: graph.nodes.length,
		graphChainCount: graph.chains.length,
	};
}

export function writeEmptyFixture({ dataDir, authFile }) {
	fs.mkdirSync(dataDir, { recursive: true });
	fs.mkdirSync(path.dirname(authFile), { recursive: true });
	fs.writeFileSync(authFile, "{}\n", { mode: 0o600 });
	return { fixture: "empty-first-run", dataDir };
}
