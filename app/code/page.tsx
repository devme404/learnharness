import type { LocalProjectsOverviewData } from "@/components/harness/local-projects-drawer";
import { CodeWorkspace } from "@/components/workspace/code-workspace";
import { getLocalProjectsOverview } from "@/src/server";

export const dynamic = "force-dynamic";

export default async function CodePage() {
	let overview: LocalProjectsOverviewData | null = null;
	try {
		overview = await getLocalProjectsOverview();
	} catch {
		overview = null;
	}

	return <CodeWorkspace initialData={overview} />;
}
