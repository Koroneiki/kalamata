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
public Steam metadata and supported Xbox 360/One Steam Input bindings. It needs
no game installation, Steam credentials, or API key. Controller omissions are
reported as warnings. Cloud directory metadata is written with automatic
directory creation disabled.

Use a dedicated output directory: a successful regeneration replaces the
entire `steam_settings` folder. This command does not generate achievements,
stats, or inventory data.
