/** Client-safe status only. Credentials and OAuth transaction data never enter this contract. */
export interface ChatGPTStatus {
	available: boolean;
	pending: boolean;
	/** App-wide ChatGPT background permission, independent of account selection. */
	allowBackgroundUse: boolean;
	activeId: string | null;
	accounts: {
		id: string; email: string; registration: string; connected: boolean; planEnabled?: boolean;
		/** Main-owned authorization recovery eligibility. Missing means unknown, not eligible.
		 * False for storage failures, paused/closed connections, and healthy authorization. */
		canSignInAgain?: boolean;
	}[];
	error: string | null;
	catalogError?: string | null;
}
export interface ChatGPTControlBridge {
	status(): Promise<ChatGPTStatus>;
	/** `mode: "copy"` starts the same transaction but hands the authorization link
	 * to the local clipboard instead of opening the default browser. */
	login(id?: string, mode?: "open" | "copy"): Promise<ChatGPTStatus>;
	cancel(): Promise<ChatGPTStatus>;
	/** Desktop only: main copies the pending sign-in link itself. The URL is never
	 * returned here, so no provider authorization URL ever enters application JS. */
	copyLink(): Promise<ChatGPTStatus>;
	/** Desktop only: open the same pending sign-in link in the default browser. */
	openLink(): Promise<ChatGPTStatus>;
	select(id: string): Promise<ChatGPTStatus>;
	/** Explicitly forget every local registration/credential for this verified identity. */
	disconnect(id: string): Promise<ChatGPTStatus>;
	logout(id: string): Promise<ChatGPTStatus>;
	consent(enabled: boolean): Promise<ChatGPTStatus>;
	onChange(callback: (notifyCatalogReaders?: boolean) => void): () => void;
}
