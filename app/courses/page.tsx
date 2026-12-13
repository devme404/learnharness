import { CoursesWorkspace } from "@/components/workspace/courses-workspace";
import { slotsConfigured } from "@/src/core";
import { getCurriculumOverview, readSettingsRecord } from "@/src/server";

export const dynamic = "force-dynamic";

export default async function CoursesPage({
	searchParams,
}: {
	searchParams: Promise<{ tab?: string; course?: string; chapter?: string }>;
}) {
	const { tab, course, chapter } = await searchParams;
	const initialCurriculum = getCurriculumOverview();
	const initialConfigured = slotsConfigured(readSettingsRecord()?.models);

	return (
		<CoursesWorkspace
			initialCurriculum={initialCurriculum}
			initialTab={tab === "new" ? "new" : "courses"}
			initialCourseId={course ?? null}
			initialChapterId={chapter ?? null}
			initialConfigured={initialConfigured}
		/>
	);
}
