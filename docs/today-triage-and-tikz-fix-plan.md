# Today triage false-positive and TikZ fence rendering fix

Status: complete (verified and deployed locally)

## Scope and decisions

- **Today triage:** Keep `simulateHorizonFeasibility().feasible` unchanged (it
  still reports unknown/beyond-horizon forecasts as not proven feasible), but
  only emit an actionable `TriageProposal` when there is a real shortfall:
  `deficitMinutes > 0` or an `at_risk` milestone, and at least one deferral
  operation. Use human milestone titles in the proposal reason.
- **Today UI:** Show "Schedule overload" only for a real minute deficit; use
  "Milestone at risk" otherwise. Do not show `−0 min` or an unknown projected
  readiness clause. Distinguish an incomplete forecast from a tight schedule.
- **TikZ compatibility:** A `latex`/`tex` fence whose source contains a TikZ
  diagram environment is routed to the host's `tikz` renderer without changing
  the saved/copyable source. Plain LaTeX code fences stay code. Tighten the
  model prompt/instructions to use the exact `tikz` fence and ASCII node labels
  (the bundled engine has no CJK fonts).
- **Deployment:** Verify with tests/typecheck/lint/build/plugin browser tests,
  package the local Linux AppImage, back up the installed copy, and replace
  `~/applications/LearnHarness-0.8.0-x86_64.AppImage`.

## Phases

1. **Done** — Fix MPC triage gating, human-readable reasons, and Today UI
   status/copy + tests. Verified real-data copy (`/tmp/dtudy-inv`) now returns
   `triage: null` while preserving `horizonFeasible: false` for unknown/beyond
   forecasts; targeted tests and `npm run typecheck` pass.
2. **Done** — Host routes `latex`/`tex` fences containing a TikZ environment
   to the canonical `tikz` renderer while preserving the original source/copy;
   prompts and instructions require the exact `tikz` fence and ASCII labels;
   plugin README reflects the repair loop and alias behavior. Targeted host,
   prompt, and plugin contract tests pass, as do all 33 plugin unit tests.
3. **Done** — Full verification passed: `npm run plugins:build-core`,
   `npm run typecheck`, `npm run lint`, full `tests/*.test.ts(x)` (7001 pass,
   4 skipped), plugin unit tests (33 pass), plugin browser
   `--tikz-blue-only` (pass), `npm run build`, `scripts/build-server.mjs`,
   and `scripts/smoke-server.mjs --electron`. Packaged with
   `electron-builder --linux --x64 --publish never`; backed up the installed
   AppImage to `LearnHarness-0.8.0-x86_64.AppImage.bak-20261217T0904`,
   installed the new `LearnHarness-0.8.0-x86_64.AppImage` (matching SHA-256
   `301f8d00...`), and restarted the packaged app (new server on `127.0.0.1:36715`).
   Note: the full upstream plugin browser suite still hits an unrelated
   pre-existing authoring-case assertion (`commutative-authoring` expects a
   failure after `\[...\]` wrapping, while the fork's healing strips that
   wrapper); it was not changed here.
