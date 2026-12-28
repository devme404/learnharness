/**
 * Deterministic normalization helpers for hypergraph node metadata
 * (KLI type, bearer kind, aliases, and core polarity token).
 *
 * Pure and browser-safe; safe to share across core, server, and agent layers.
 */

import type { BearerKind, KliType } from "../contracts/hypergraph.ts";

export const VALID_KLI_TYPES: ReadonlySet<KliType> = new Set([
	"fact",
	"procedure",
	"principle",
	"strategy",
]);

const KLI_TYPE_MAP: Readonly<Record<string, KliType>> = {
	fact: "fact",
	definition: "fact",
	concept: "fact",
	property: "fact",
	classification: "fact",
	phenomenon: "fact",
	distinction: "fact",
	representation: "fact",
	condition: "fact",
	identity: "fact",

	procedure: "procedure",
	method: "procedure",
	derivation: "procedure",
	process: "procedure",
	calculation_rule: "procedure",
	application: "procedure",

	principle: "principle",
	law: "principle",
	theorem: "principle",
	formula: "principle",
	model: "principle",
	rule: "principle",
	relation: "principle",
	relationship: "principle",
	criterion: "principle",
	mechanism: "principle",

	strategy: "strategy",
};

export function normalizeKliType(raw: unknown): KliType {
	if (typeof raw !== "string") return "principle";
	if (VALID_KLI_TYPES.has(raw as KliType)) return raw as KliType;
	const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
	return KLI_TYPE_MAP[norm] ?? "principle";
}

export const VALID_BEARER_KINDS: ReadonlySet<BearerKind> = new Set([
	"abstract_formal",
	"physical_device",
	"software_system",
	"social_economic_entity",
	"biological_system",
	"other",
]);

const SOFTWARE_SYSTEM_KEYWORDS: ReadonlyArray<string> = [
	"mutex",
	"thread",
	"process",
	"socket",
	"kernel",
	"compiler",
	"database",
	"cache",
	"scheduler",
	"tcp",
	"http",
	"rpc",
	"pipeline",
	"filesystem",
	"memory_allocator",
	"container",
];

const BIOLOGICAL_SYSTEM_KEYWORDS: ReadonlyArray<string> = [
	"cell",
	"neuron",
	"enzyme",
	"protein",
	"gene",
	"dna",
	"rna",
	"membrane",
	"organism",
	"tissue",
	"synapse",
];

const SOCIAL_ECONOMIC_ENTITY_KEYWORDS: ReadonlyArray<string> = [
	"market",
	"firm",
	"price",
	"consumer",
	"gdp",
	"inflation",
	"contract",
	"institution",
	"portfolio",
	"option",
];

const PHYSICAL_DEVICE_KEYWORDS: ReadonlyArray<string> = [
	"capacitor",
	"inductor",
	"solenoid",
	"toroid",
	"conductor",
	"resistor",
	"circuit",
	"diode",
	"mosfet",
	"bjt",
	"coil",
	"dipole",
	"grating",
	"slit",
	"prism",
	"film",
	"interferometer",
	"crystal",
	"mirror",
	"lens",
	"battery",
	"magnet",
	"ferromagnetic",
	"wire",
	"shell",
	"sphere",
	"cylinder",
	"ring",
	"disk",
	"sheet",
	"plane_conductor",
	"dielectric",
	"cavity",
	"polarizer",
	"wave_plate",
	"waveguide",
	"antenna",
	"electrode",
	"transformer",
];

const ABSTRACT_FORMAL_KEYWORDS: ReadonlyArray<string> = [
	"function",
	"distribution",
	"probability",
	"random_variable",
	"event",
	"sample_space",
	"integral",
	"derivative",
	"series",
	"limit",
	"matrix",
	"vector",
	"field",
	"wave",
	"equation",
	"law",
	"theorem",
	"operator",
	"curve",
	"domain",
	"set",
	"number",
	"complex",
	"harmonic",
	"analytic",
	"residue",
	"singularity",
	"contour",
	"transform",
	"fourier",
	"laplace",
	"variance",
	"expectation",
	"estimator",
	"hypothesis",
	"test",
	"confidence_interval",
	"regression",
	"statistic",
	"flux",
	"potential",
	"energy",
	"current",
	"charge",
	"force",
	"momentum",
	"diffraction",
	"interference",
	"polarization",
	"refraction",
	"reflection",
	"spectrum",
	"symmetry",
	"gradient",
	"divergence",
	"curl",
	"manifold",
	"graph",
	"metric",
	"norm",
	"bound",
	"convergence",
	"independence",
	"density",
	"mass",
	"moment",
	"correlation",
	"covariance",
	"entropy",
	"frequency",
	"phase",
	"amplitude",
	"continuity",
	"discontinuity",
	"scalar",
	"surface",
	"volume",
	"line",
	"angle",
	"argument",
	"modulus",
	"conjugate",
	"polynomial",
	"root",
	"power",
	"exponential",
	"logarithm",
	"trigonometric",
	"hyperbolic",
	"point",
	"subset",
	"boundary",
	"region",
	"interval",
	"quantile",
	"median",
	"sample",
	"population",
	"parameter",
	"likelihood",
	"bayes",
	"conditional",
	"marginal",
	"joint",
	"binomial",
	"poisson",
	"normal",
	"uniform",
	"gamma",
	"chi",
	"student",
	"gaussian",
	"electromotive",
	"emf",
	"inductance",
	"capacitance",
	"resistance",
	"conductivity",
	"permittivity",
	"permeability",
	"susceptibility",
	"poynting",
	"maxwell",
	"ampere",
	"faraday",
	"lenz",
	"biot",
	"savart",
	"lorentz",
	"coulomb",
	"gauss",
	"stokes",
	"green",
	"cauchy",
	"riemann",
	"laurent",
	"taylor",
	"bragg",
	"huygens",
	"fresnel",
	"brewster",
	"malus",
	"hall",
	"work",
	"torque",
	"velocity",
	"acceleration",
	"radius",
	"distance",
	"coordinate",
	"oscillation",
	"resonance",
	"impedance",
	"admittance",
	"phasor",
];

const MATH_KERNEL_MODIFIERS: ReadonlyArray<string> = [
	"gaussian",
	"integral",
	"heat",
	"convolution",
	"dirichlet",
	"fejer",
	"green",
	"poisson",
	"fourier",
	"laplace",
	"hermite",
	"linear",
	"positive",
	"reproducing",
];

function matchesAnyKeyword(
	paddedEntity: string,
	tokens: ReadonlySet<string>,
	keywords: ReadonlyArray<string>,
): boolean {
	for (const kw of keywords) {
		if (kw.includes("_")) {
			if (paddedEntity.includes(`_${kw}_`)) return true;
		} else if (tokens.has(kw)) {
			return true;
		}
	}
	return false;
}

export function inferBearerKind(entity: string, rawKind?: unknown): BearerKind {
	if (
		typeof rawKind === "string" &&
		VALID_BEARER_KINDS.has(rawKind as BearerKind) &&
		rawKind !== "other"
	) {
		return rawKind as BearerKind;
	}

	const norm = entity
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	if (norm.length === 0 || norm === "unknown") return "other";

	const tokens = new Set(norm.split("_").filter(Boolean));
	const padded = `_${norm}_`;

	if (tokens.has("kernel") && matchesAnyKeyword(padded, tokens, MATH_KERNEL_MODIFIERS)) {
		return "abstract_formal";
	}
	if (matchesAnyKeyword(padded, tokens, SOFTWARE_SYSTEM_KEYWORDS)) return "software_system";
	if (matchesAnyKeyword(padded, tokens, BIOLOGICAL_SYSTEM_KEYWORDS)) return "biological_system";
	if (matchesAnyKeyword(padded, tokens, SOCIAL_ECONOMIC_ENTITY_KEYWORDS)) {
		return "social_economic_entity";
	}
	if (matchesAnyKeyword(padded, tokens, PHYSICAL_DEVICE_KEYWORDS)) return "physical_device";
	if (matchesAnyKeyword(padded, tokens, ABSTRACT_FORMAL_KEYWORDS)) return "abstract_formal";

	return "other";
}

const MULTI_SENTENCE_RE = /[.!?。！？]\s+\S/;

export function sanitizeAliases(aliases: ReadonlyArray<string>, maxLen = 80): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of aliases) {
		const alias = raw.trim();
		if (alias.length === 0) continue;
		if (alias.length > maxLen) continue;
		if (alias.includes("\n") || alias.includes("\r")) continue;
		if (MULTI_SENTENCE_RE.test(alias)) continue;
		if (seen.has(alias)) continue;
		seen.add(alias);
		out.push(alias);
	}
	return out;
}

const CORE_POLARITY_PUNCT_RE = /[.!?。！？]/;

export function normalizeCorePolarityToken(raw: unknown): string {
	if (typeof raw !== "string") return "neutral";
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed.length > 32) return "neutral";
	if (CORE_POLARITY_PUNCT_RE.test(trimmed)) return "neutral";

	const lower = trimmed.toLowerCase();
	if (lower === "positive" || lower === "negative" || lower === "neutral") {
		return lower;
	}

	const snake = lower
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return snake.length > 0 ? snake : "neutral";
}
