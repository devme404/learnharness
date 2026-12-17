# Dtudy guide

Dtudy is the local-first fork of LearnHarness focused on long-term course study.
The fork app version is `0.9.2`, aligned with the integrated LearnHarness `0.9.2`
upstream runtime. See [Syncing upstream LearnHarness](upstream-sync.md) for merge
and version policy.

## Today, sessions, and evidence

- The Today desk opens with **Continue** when an unfinished session is waiting
  for you on an unanswered check or an active problem. Otherwise it shows the
  first queue item as **Up next**, followed by the rest of the agenda.
- Planned minutes on the agenda, hero, daily budget, and time-allocation bar are
  estimates. They are not measured study time, and Dtudy does not log study
  durations. **Last active** is a timestamp and not a time-on-task total.
- The right rail collects planned budget and energy pacing, milestone forecasts,
  due reviews, dated work due in the next seven days plus overdue items, and
  code-defense status. The dated window is not a calendar week. Schedule triage
  appears for a minute deficit or an at-risk milestone. An incomplete forecast
  links to schedule negotiation.
- In a session, a resume cue points back to a pending question or problem when
  its dock is collapsed, obscured, or scrolled out of view. **Session evidence**
  summarizes submitted graded checks and links directly to confident misses.
- Confidence calibration appears on graded quiz answers and in the finish
  summary. Only native graded quiz submissions count. Ask/explain answers,
  dismissed or ungraded records, plugin questions, and pending calls are ignored.
  "I don't know" counts as a missed check without inventing a confidence value.
- **Finish session** saves the session and handles chapter handoff explicitly.
  Finishing never marks a chapter done.

## Chapters, lecture coverage, and schedules

Chapter state comes from separate stored facts. Sessions do not set it.

- **Done** is personal completion set manually with **Mark done** or
  **Complete & Next** on the course page, or through the finish-session handoff.
  **Undo** reverses chapter completion and restores the chapter to the outline.
- **Lecture covered** means a lecture check-in was confirmed. **Confirm covered**
  records coverage and prompts a coverage probe without marking the chapter done
  or proving mastery. **Not covered** retires the prompt. **Keep for later**
  records nothing and leaves the prompt pending.
- **Concepts ready**, **Outline**, and **Skipped** reflect concept materialization
  and outline state. Course filters use these states without changing completion.
- The current chapter pointer is explicit. Advances and pointer writes guard
  against a stale page overwriting a moved pointer. The finish handoff re-reads
  the outline.
- Schedule proposals and deferrals are per course. Triage-only operations use
  stable ids, so applying the same proposal is idempotent. A shared concept
  deferred in one course remains eligible through another active course that has
  not deferred it. It is blocked only where every eligible course defers it.
  Unbound nodes with no course attribution fall back to being blocked when
  deferred anywhere. Deferrals are scheduling choices and do not record
  learning.

## Local version, updates, and data

- The fork retains the LearnHarness desktop `appId` and `productName` and the
  same existing profile while integrating upstream runtime changes. Fork builds
  are local, disable the upstream auto-updater, and add `dtudy://` links. The
  README download and release links point to upstream LearnHarness. See
  [Local Linux build and install](local-linux-install.md) and
  [Development](development.md).
- The repository ships without real learner, account, or provider data. Chats,
  graphs, and settings live in the local learning-data root, and saved keys live
  in the auth file. Session content sent to a configured model provider reaches
  that provider. Preview and test fixtures are synthetic. For safe local work,
  use throwaway `LH_DATA_DIR` and `LH_AUTH_FILE` paths as described in
  [Safe local work](development.md#safe-local-work). Do not commit credentials,
  `.env` files, or personal learning records.

## Local development, tests, and preview

```sh
npm ci
npm run plugins:setup
npm run dev          # normally http://localhost:3000
npm run desktop:dev  # Next dev + Electron
npm run build        # stage core plugins, then production/standalone build
npm start            # serve the production build
```

Run the documented checks in [Development](development.md). Tests use a preloaded
throwaway data root and injected engines, fixtures, and fake transports. They need
no paid model or real sign-in. Run a focused test file with the same preload:

```sh
NODE_ENV=test node_modules/.bin/tsx --import "$PWD/tests/setup/isolated-data.ts" \
  --test --test-concurrency=1 tests/name.test.ts
```

For a browser preview, first run `npm run build`, then:

```sh
node scripts/preview-dtudy.mjs --interact --out /tmp/dtudy-preview
```

The harness reuses an existing `.next` build and does not build, start a dev
server, attach to a live app, or contact providers or network services. It needs
POSIX process groups and a local Chromium at `/usr/bin/chromium`, `CHROME_PATH`,
or `--chrome <path>`. The script starts its own isolated loopback server with
throwaway `HOME`/XDG/`LH_DATA_DIR`/`LH_AUTH_FILE` profiles and synthetic populated
and empty-first-run fixtures. It writes Today, Courses, in-progress chat, New
Session, and Graph screenshots at 1440x900 and 1024x768 into the `--out`
directory. `--interact` also drives browser clicks and typing on the populated
fixture. Screenshots are written even on failure. The script exits non-zero on
overflow, page or console errors, failed or blocked requests, or fixture or
interaction failures.
