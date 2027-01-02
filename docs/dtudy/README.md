# Dtudy internal documentation

Fork-specific engineering references for storage, runtime isolation, and
performance instrumentation. User-facing guides and top-level contracts remain
in [`docs/`](../README.md).

## Related top-level guides

- [Dtudy guide](../dtudy-renewal.md) — fork workflows, constraints, local development, and preview.
- [Syncing upstream LearnHarness](../upstream-sync.md) — merge procedure, version policy, and thin-seam rules.
- [Maintenance state](../maintenance-state.md) — bounded maintenance records and runtime migration safety.
- [Local Linux build and install](../local-linux-install.md) — self-built AppImage, desktop integration, and update policy.

## Storage, isolation, and performance notes

- [Derived index storage](derived-index-storage.md) — SQLite WAL layout, rebuild reuse, and fallback storage.
- [Isolated runtime](isolated-runtime.md) — throwaway profiles, offline network guards, and test/build isolation.
- [Jobs and activity performance](jobs-activity-performance.md) — single-scan activity and sweep accounting.
- [Learning summary performance](learning-summary-performance.md) — cold/warm read budgets and summary export.
- [List and graph cache surfaces](list-graph-cache-surfaces.md) — cache ownership and invalidation boundaries.
- [Queue preparation performance](queue-preparation-performance.md) — synthetic call/read counts and coalescing.
