# Kalamata

Kalamata is a desktop app for downloading and managing Steam game files on
macOS and Windows. Look up a game by its Steam App ID, choose the depots
(file packages) you want, and install them to a folder of your choice.

## Features

- Install, update, repair, and uninstall game files.
- Choose platform and language depots, or pin a specific manifest version.
- Manage downloads with pause, resume, and cancel controls.
- Set up and manage ColdClient for installed games on Windows.

## Standalone Steam settings generator

In Kalamata, open **Settings → Steam settings**. Sign in to Steam to include
typed stats, achievement progress, and translated achievement text. Enter a
Steam Guard code or approve the sign-in in the Steam mobile app. Kalamata saves
the refresh token in your OS credential store and reuses it on later generations.

Enter an AppID and choose a folder. Kalamata writes
`<folder>/<AppID>/steam_settings`. You can also generate public metadata without
signing in. Generation requires GBE Fork from **Settings → ColdClient
dependencies** in the Windows build. The generator uses the installed release's
INI examples and assets.

For anonymous generation from the terminal:

```sh
bun run steam-settings 981750 ./generated/981750 "/path/to/Kalamata/user-data"
```

Use **Open user data folder** in Settings to locate the user-data directory for
the app channel with GBE Fork installed. The command writes `steam_settings`
inside the given output directory, using
public Steam metadata, supported Xbox 360/One Steam Input bindings, and public
achievements with icons and global unlock rates, plus inventory definitions
where publicly available. It needs no game installation, Steam credentials, or
API key. Cloud directory metadata is written with automatic directory creation
disabled.

The generator does not read a local Steam installation. The desktop app uses
Kalamata's installed depot list when available; otherwise it uses the base app's
depot list, as the CLI does. If the full stats schema is unavailable, either
entry point keeps existing stats, progress rules, and achievement translations
for the same AppID.

Use a dedicated output directory per AppID. Kalamata only replaces a nonempty
`steam_settings` directory when its `steam_appid.txt` matches. Regenerating
keeps files the generator doesn't manage, including custom or edited
controller bindings. A retry recovers an interrupted publish before fetching
fresh metadata. The per-output lock lives at
`installations/<output-path-hash>/steam-settings.lock` in Kalamata's user-data
directory. Use the same user-data directory for desktop and CLI runs targeting
the same output.

Achievement images are stored directly in `steam_settings/img`. A successful
refresh replaces the old `img/kalamata-achievements` layout and keeps unrelated
images. If Steam omits an icon or returns HTTP 404 or 410 for it, Kalamata keeps
the achievement and supplies a placeholder. A failed refresh keeps previous
achievement files; a confirmed empty schema removes them.
Unlock rates are optional. When inventory definitions are available, Kalamata
seeds one of each item unless a starting inventory file already exists.
