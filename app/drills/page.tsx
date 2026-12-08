import { DrillsWorkspace } from "@/components/workspace/drills-workspace";

export const dynamic = "force-dynamic";

export default async function DrillsPage({
	searchParams,
}: {
	searchParams: Promise<{ course?: string }>;
}) {
	const { course } = await searchParams;
	const initialCourseId = typeof course === "string" && course.trim() ? course.trim() : undefined;

	return <DrillsWorkspace initialCourseId={initialCourseId} />;
}
