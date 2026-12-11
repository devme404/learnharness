import { notFound } from "next/navigation";
import { PreviewApp } from "@/components/dev-preview/preview-app";

/**
 * /dev/preview — design signoff for the frontend redesign (P0).
 *
 * Development only: in a production build the route does not exist. It is
 * linked from nowhere in the app; the URL is the entry point. P6 either
 * removes it or keeps it behind this same guard.
 */
export const dynamic = "force-dynamic";

export default function DevPreviewPage() {
	if (process.env.NODE_ENV === "production") notFound();
	return <PreviewApp />;
}
