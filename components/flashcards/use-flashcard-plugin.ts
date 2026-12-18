"use client";

import { useCallback, useEffect, useState } from "react";
import { usePlugins } from "@/components/plugins";

export interface FlashcardPluginClient {
  status: "loading" | "enabled" | "disabled";
  enabled: boolean;
  error?: string;
  call<T = unknown>(operation: string, input?: unknown): Promise<T>;
  refresh(): void;
}

interface ProbeInfo {
  enabled: boolean;
  status?: string;
}

function isPluginInfo(value: unknown): value is { id?: unknown; enabled?: unknown; status?: unknown } {
  return Boolean(value) && typeof value === "object";
}

/** Resolve the core Flashcards plugin through the host-managed plugin state,
 * with a small direct catalogue probe for standalone surfaces (Today/Session
 * evidence) that may render outside the plugin provider's settled snapshot.
 * Disabled/errored plugins are never treated as callable. */
export function useFlashcardPlugin(): FlashcardPluginClient {
  const { snapshot } = usePlugins();
  const snapshotPlugin = snapshot.plugins.find((plugin) => plugin.info.id === "flashcards");
  const [probe, setProbe] = useState<ProbeInfo | null | undefined>(undefined);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (snapshotPlugin) return;
    let live = true;
    void fetch("/api/plugins", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return null;
        const data = (await response.json().catch(() => null)) as { plugins?: unknown } | null;
        const list = Array.isArray(data?.plugins) ? data.plugins : [];
        const hit = list.find((entry) => isPluginInfo(entry) && entry.id === "flashcards");
        if (!isPluginInfo(hit)) return null;
        return {
          enabled: hit.enabled === true,
          status: typeof hit.status === "string" ? hit.status : undefined,
        } satisfies ProbeInfo;
      })
      .then((value) => {
        if (live) setProbe(value ?? null);
      })
      .catch(() => {
        if (live) setProbe(null);
      });
    return () => {
      live = false;
    };
  }, [snapshotPlugin, nonce]);

  const enabled = snapshotPlugin
    ? Boolean(
        snapshotPlugin.info.enabled &&
          snapshotPlugin.phase === "active" &&
          snapshotPlugin.info.status !== "error",
      )
    : Boolean(probe?.enabled && probe.status !== "error");

  const status: FlashcardPluginClient["status"] = enabled
    ? "enabled"
    : snapshotPlugin || probe !== undefined
      ? "disabled"
      : "loading";

  const call = useCallback(async <T = unknown>(operation: string, input?: unknown): Promise<T> => {
    const response = await fetch("/api/plugins/flashcards/call", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation, ...(input === undefined ? {} : { input }) }),
    });
    const payload = (await response.json().catch(() => ({}))) as {
      result?: T;
      error?: string;
    };
    if (!response.ok) {
      throw new Error(
        typeof payload.error === "string" && payload.error
          ? payload.error
          : `Flashcards request failed (${response.status}).`,
      );
    }
    return payload.result as T;
  }, []);

  const refresh = useCallback(() => {
    setProbe(undefined);
    setNonce((value) => value + 1);
  }, []);

  return { status, enabled, call, refresh };
}
