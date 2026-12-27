import type { LocalProjectRegistration, LocalProjectSnapshot } from "@/src/core";

export interface LocalProjectDailySummaryData {
	date: string;
	hasRecommendation: boolean;
	projectId?: string;
	projectName?: string;
	snapshotId?: string;
	commitCount: number;
	snapshotCount: number;
	hotspotCount: number;
	primarySymbol?: string;
	secondarySymbol?: string;
	questionMode?: string;
	suspicionScore?: number;
	recommendationText: string;
}

export interface LocalProjectsOverviewData {
	projects: LocalProjectRegistration[];
	snapshots: LocalProjectSnapshot[];
	dailySummary?: LocalProjectDailySummaryData;
	cliCommands: {
		hookInstall: string;
		capture: string;
		defend?: string;
	};
	dataDir?: string;
}
