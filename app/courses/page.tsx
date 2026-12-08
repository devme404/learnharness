import { CoursesWorkspace } from "@/components/workspace/courses-workspace";
import { slotsConfigured } from "@/src/core";
import { getCurriculumOverview, readSettingsRecord } from "@/src/server";

export const dynamic = "force-dynamic";

export default async function CoursesPage({
	searchParams,
}: {
	searchParams: Promise<{ tab?: string; course?: string }>;
}) {
	const { tab, course } = await searchParams;
	const initialCurriculum = getCurriculumOverview();
	const initialConfigured = slotsConfigured(readSettingsRecord()?.models);

	return (
		<CoursesWorkspace
			initialCurriculum={initialCurriculum}
			initialTab={tab === "import" ? "import" : "courses"}
			initialCourseId={course ?? null}
			initialConfigured={initialConfigured}
		/>
	);
}
