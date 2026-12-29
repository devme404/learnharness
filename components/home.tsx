"use client";

import { DtudyHome } from "./harness/dtudy-home";

/** Top-level shell seam: Dtudy renders its Today Focus Brief Home. */
export function Home(props: Parameters<typeof DtudyHome>[0]) {
	return <DtudyHome {...props} />;
}
