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

```sh
bun run steam-settings 981750 ./generated/981750
```

The command writes `steam_settings` inside the given output directory, using
public Steam metadata, supported Xbox 360/One Steam Input bindings, and public
achievements with icons and global unlock rates where available. It needs no
game installation, Steam credentials, or API key. Cloud directory metadata is
written with automatic directory creation disabled.

Use a dedicated output directory per AppID. Regenerating the same AppID keeps
files the generator doesn't manage, including custom or edited controller
bindings. A retry recovers an interrupted publish before fetching fresh
metadata. Keep the `.steam_settings.lock` file alongside `steam_settings` so
concurrent runs share the same lock.

If Steam's public achievement data or a referenced icon is unavailable, the
previous achievement files are kept. A confirmed empty schema removes them.
Unlock rates are optional. The command doesn't generate typed stats,
achievement progress rules, or inventory data.
