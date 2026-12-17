# Today triage false-positive and TikZ fence rendering fix

Status: phase 1 complete; phase 2 pending; phase 3 pending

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
2. Add TikZ fence alias routing and prompt/instruction clarifications + tests.
3. Run full verification, package, smoke-test, and deploy locally.
