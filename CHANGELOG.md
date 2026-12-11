# Changelog

## v1.3.0

Release date: 11.12.2026

[compare changes](https://github.com/Koroneiki/kalamata/compare/v1.2.0...v1.3.0)

### 🚀 New

- **library:** Find games by name in Steam when adding them to the library.
- **steam settings:** Generate per-game Goldberg settings using the installed GBE Fork templates, including DLC, achievements, inventory, controller mappings, and Steam Cloud save paths where available.
- **steam sign-in:** Optionally sign in to fetch typed game stats, achievement progress rules, and translated achievement text.
- **goldberg:** Edit per-game INI settings and toggle individual DLCs from game settings.

### ✨ Enhancements

- **goldberg:** Refresh generated settings and managed ColdClient files in the background while preserving custom settings and pending editor changes.
- **sidebar:** See available game updates and active game download progress next to library entries.
- **updates:** Use the same review for current and historical builds, and prepare the depot resources needed for a rollback before starting.
- **downloads:** Reduce disk reads when planning updates and decode downloaded chunks asynchronously.

### 🩹 Fixes

- **installs:** Recover library entries whose game folders disappeared and prevent multiple games from reserving the same installation path.
- **downloads:** Preserve recovery information across interrupted updates and improve recovery after failures during file replacement.
- **coldclient:** Handle Unicode game paths and retry directory moves when Windows temporarily locks files.
- **windows:** Open the desktop window independently of updater setup, show the Kalamata icon in the title bar, and support pinning Kalamata to the taskbar.
- **library:** Load game icons from the current Steam endpoint and keep the scrollbar inside the page margin.

### 🏡 Chore

- **dependencies:** Upgrade Electrobun to 2.0.8 and update application and development dependencies.
- **release:** Run the full test suite during release verification, including on the Windows release runner.

### ❤️ Contributors

- Koroneiki <101889814+Koroneiki@users.noreply.github.com>

## v1.2.0

Release date: 30.11.2026

[compare changes](https://github.com/Koroneiki/kalamata/compare/v1.1.0...v1.2.0)

### 🚀 New

- **build history:** Browse public Steam builds, import SteamDB history directly or from a saved HTML file, and install compatible historical builds.
- **updates:** Identify the installed and current public builds, and preview depot changes before installing a build update.
- **settings:** Read the changelog in Settings and see what's new on the first launch after an update.

### ✨ Enhancements

- **downloads:** Show transfer speed, ETA, and active Steam cache sites in Downloads. Keep the latest estimates when an operation is paused.
- **downloads:** Keep staging and recovery files under Kalamata's app data and support game folders on a different drive.
- **install:** Remember the base installation directory, suggest Steam's game folder name, and keep the current selection while the preview loads.
- **depots:** Use status icons to show whether depot keys and manifests are available.
- **history:** Show which provider supplied a Steam manifest request code.

### 🩹 Fixes

- **downloads:** Keep progress tied to the current operation and distinguish patching and file preparation from transfers.
- **history:** Exclude routine automatic depot-key misses from the job history.
- **windows:** Release SQLite file handles when closing the database.

### 🏡 Chore

- **dependencies:** Upgrade Electrobun to 2.0.7 and the development and CI Bun toolchain to 1.4.5, alongside other dependency updates.
- **release:** Make failures in either Windows test suite fail the release job.

### ❤️ Contributors

- Koroneiki <101889814+Koroneiki@users.noreply.github.com>

## v1.1.0

Release date: 09.10.2026

[compare changes](https://github.com/Koroneiki/kalamata/compare/v1.0.5...v1.1.0)

### 🚀 New

- **downloads:** Add a shared background job queue for depot keys, manifests, ColdClient work, dependency downloads, and application updates.
- **history:** Keep a persistent, unified history of game operations and background jobs with timestamps, transferred bytes, and failure details.
- **library:** Automatically prepare missing depot keys and manifests for library games in the background.
- **updates:** Download and stage Kalamata updates in the background before offering installation from Settings.
- **settings:** Download or remove individual ColdClient dependencies.
- **diagnostics:** Add a separate network log with Steam CDN transfer summaries.

### ✨ Enhancements

- **downloads:** Group manifest acquisitions by game with cumulative progress, and keep unresolved game failures visible in Next up.
- **desktop:** Show active and queued background work in a read-only Jobs section, with completed activity and operation details in History.
- **manifests:** Expand request-code and GitHub fallbacks, and share Hubcap archive downloads between depot-key and manifest acquisition.
- **desktop:** Show the Kalamata icon in the sidebar header.

### 🩹 Fixes

- **downloads:** Preserve resumable work when the application shuts down.
- **downloads:** Correct background job retry and shutdown handling.
- **updates:** Prepare the recorded installed manifests needed for game updates.
- **depot-keys:** Preserve Steam request order and verify acquired keys against manifests with CDN failover.
- **history:** Avoid recording cached manifest reads as new downloads.

### 💅 Refactors

- **steam:** Centralize and share application product-info requests.

### 🏡 Chore

- **docs:** Simplify the user-facing README and update background-job documentation.
- **history:** Store activity history in its own subdirectory.

### ✅ Tests

- **downloads:** Cover background jobs, persistent history, shutdown recovery, resource acquisition, application updates, and network diagnostics.

### ❤️ Contributors

- Koroneiki <101889814+Koroneiki@users.noreply.github.com>

## v1.0.5

Release date: 22.09.2026

[compare changes](https://github.com/Koroneiki/kalamata/compare/v1.0.4...v1.0.5)

### 🚀 New

- **settings:** Remember the last selected installation directory.

### 🩹 Fixes

- **achievements:** Skip unused Achievement Watcher output and warn when achievement images are incomplete.
- **settings:** Open Hubcap API key management in the external browser.
- **downloads:** Preserve progress across Steam disconnects and transport aborts.
- **recovery:** Preserve staged files when a transaction journal cannot be read.

### 💅 Refactors

- **services:** Consolidate backend service contracts.
- **desktop:** Centralize toast presentation.
- **codebase:** Replace filtered array mappings with direct iteration.

### 🏡 Chore

- **quality:** Update the vendored anti-slop rules and remove obsolete Impeccable project files.

### ❤️ Contributors

- Koroneiki <101889814+Koroneiki@users.noreply.github.com>

## v1.0.4

Release date: 18.09.2026

[compare changes](https://github.com/Koroneiki/kalamata/compare/v1.0.3...v1.0.4)

### 🚀 New

- **updates:** Check for, install, and restart into new Kalamata releases from Settings.

### 🩹 Fixes

- **coldclient:** Select the Visual Studio 2026 Goldberg emulator release asset.

### 🏡 Chore

- **release:** Publish Electrobun update metadata, full packages, and delta patches with their generated names.

### ❤️ Contributors

- Koroneiki <101889814+Koroneiki@users.noreply.github.com>

## v1.0.3

Release date: 15.09.2026

[compare changes](https://github.com/Koroneiki/kalamata/compare/v1.0.2...v1.0.3)

### 🚀 New

- **manifests:** Fall back to Hubcap when Steam cannot provide a depot manifest.

### 🩹 Fixes

- **downloads:** Copy native decompression buffers before transferring them to Bun workers.

### 🏡 Chore

- **dependencies:** Update application and development dependencies to their latest compatible releases.

### ❤️ Contributors

- Koroneiki <101889814+Koroneiki@users.noreply.github.com>

## v1.0.2

Release date: 05.09.2026

[compare changes](https://github.com/Koroneiki/kalamata/compare/v1.0.1...v1.0.2)

### 🩹 Fixes

- **windows:** Use a supported icon size when packaging the application.

### 🏡 Chore

- **runtime:** Migrate development and release tooling to Electrobun 2.

### ❤️ Contributors

- Koroneiki <101889814+Koroneiki@users.noreply.github.com>

## v1.0.1

Release date: 26.08.2026

[compare changes](https://github.com/Koroneiki/kalamata/compare/v1.0.0...v1.0.1)

### 🚀 New

- **diagnostics:** Correlate operation planning, download, transaction, recovery, and failure events.

### ✨ Enhancements

- **updates:** Skip validation for unchanged files when planning and applying updates.

### 🩹 Fixes

- **preview:** Account for encrypted manifests, reusable chunks, reused files, and overlapping depot paths in download and temporary-space estimates.

### ✅ Tests

- **preview:** Pin case-only path coverage to the Windows target platform.

### ❤️ Contributors

- Koroneiki <101889814+Koroneiki@users.noreply.github.com>

## v1.0.0

Release date: 22.08.2026

[compare changes](https://github.com/Koroneiki/kalamata/compare/v0.2.0...v1.0.0)

### 🚀 New

- **coldclient:** Set up, inspect, configure, regenerate, update, and remove managed ColdClient installations.
- **coldclient:** Review dependency sources, binary architectures, configuration changes, and GSE Tools owner data before applying them.
- **coldclient:** Diagnose setup failures and recover interrupted dependency replacement safely.

### ✨ Enhancements

- **coldclient:** Show installation and GSE Tools operation status in application details and the terminal.
- **downloads:** Acquire custom manifests in the background and retain query data while navigating.
- **desktop:** Restore responsive sidebar resizing and refine application details and settings.

### 🩹 Fixes

- **downloads:** Recover interrupted downloads without incorrectly entering repair mode and refresh exhausted Steam content servers.
- **steam:** Select a compatible Steam transport for Bun 1.4 and isolate package-discovery failures to their requests.
- **coldclient:** Serialize setup dependencies, throttle startup checks, detect removed dependencies, and block conflicting depot work during recovery.
- **library:** Remove library entries and managed ColdClient files without leaving unsafe partial state.

### 💅 Refactors

- **backend:** Split main-process orchestration from the Bun entrypoint and share durable filesystem operations.
- **coldclient:** Simplify setup validation and recovery policy.

### 🏡 Chore

- **runtime:** Migrate development, CI, and release builds to Bun 1.4.

### ✅ Tests

- **coldclient:** Cover dependency management, configuration generation, replacement recovery, operation coordination, and database persistence.
- **downloads:** Extend transaction, queue recovery, output-lock, and decompression coverage.
- **rpc:** Cover ColdClient schemas, diagnostics, and product information boundaries.

### 📖 Documentation

- **coldclient:** Document dependency policy, folder setup, and the managed setup process.

### ❤️ Contributors

- Koroneiki <101889814+Koroneiki@users.noreply.github.com>

## v0.2.0

Release date: 19.08.2026

[compare changes](https://github.com/Koroneiki/kalamata/compare/v0.1.0...v0.2.0)

### 🚀 New

- **downloads:** Persist application operations across restarts and allow pending downloads to be prioritized.
- **updates:** Discover available application updates and queue reviewed updates from the library.
- **resources:** Acquire depot keys through Hubcap when Steam cannot provide them.

### ✨ Enhancements

- **downloads:** Show estimated progress while preparing and downloading application files.
- **depots:** Filter depots and DLC by Steam store package eligibility.
- **desktop:** Refine the application details, settings, and window layout.

### 🩹 Fixes

- **resources:** Cache automatic resource acquisitions to avoid duplicate requests.
- **depots:** Treat unresolved DLC ownership as unknown instead of eligible.
- **preview:** Keep operation previews limited to manifest acquisition.

### 💅 Refactors

- **codebase:** Add Fallow analysis and simplify backend workflows and frontend components #1.

### 🏡 Chore

- **release:** Pin release builds to stable Bun 1.3.13.

### ✅ Tests

- **behavior:** Focus tests on queue persistence, update discovery, resource acquisition, progress reporting, and recovery contracts.

### 📖 Documentation

- **project:** Clarify architecture, download behavior, release maintenance, and code-quality guidance.

### ❤️ Contributors

- Koroneiki <101889814+Koroneiki@users.noreply.github.com>

## v0.1.0

Release date: 14.08.2026

[source at release](https://github.com/Koroneiki/kalamata/tree/v0.1.0)

### 🚀 New

- **library:** Look up public Steam applications and maintain a local game library.
- **resources:** Acquire and validate public-branch manifests and depot keys.
- **downloads:** Install, update, verify, pause, resume, repair, and uninstall selected depots through a transactional operation queue.
- **recovery:** Persist operation state and recover interrupted installations.
- **desktop:** Package the application for macOS ARM64 and Windows x64.

### ✨ Enhancements

- **preview:** Show affected files and download-size bounds before starting an operation.
- **settings:** Configure depot visibility, target platforms, automatic resource acquisition, and per-game installation behavior.
- **diagnostics:** Record local rotating diagnostic logs for startup, recovery, operation, and shutdown failures.

### ✅ Tests

- **backend:** Cover database migrations, manifest validation, transactional installation, operation lifecycle, and crash recovery.
- **release:** Verify formatting, linting, types, tests, native builds, and installer selection in CI.

### 📖 Documentation

- **release:** Document installation, manual updates, local data, licensing, and release maintenance.

### ❤️ Contributors

- Koroneiki <101889814+Koroneiki@users.noreply.github.com>
