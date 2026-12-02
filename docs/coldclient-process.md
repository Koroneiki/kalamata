# How Kalamata builds `_ColdClient`

ColdClient setup creates a separate `_ColdClient` folder inside an installed
game. It does not copy, replace, or patch the game's executable or Steam API
DLL.

The process is available only on Windows and uses upstream releases of GBE
Fork and 7-Zip:

- GBE Fork supplies the loader, runtime DLLs, injection DLLs, and interface
  generator.
- `7zr.exe` extracts the GBE Fork release archive.

Use **Generate Steam Settings** in the game's settings for the
[separate Steam settings operation](steam-settings.md). Either operation can
run first.

The exact dependency sources and validation policy are documented in
[ColdClient dependency policy](coldclient-dependencies.md).

## 1. Inspect the installed game

Kalamata scans the game directory for `.exe` files and Steam API DLLs. Existing
ColdClient and Kalamata working directories are excluded from the scan.

It then prepares the setup choices:

1. If exactly one executable has `shipping` in its filename, select it.
2. If several executables have `shipping` in their filename, require the user
   to choose between those files.
3. If there is no shipping executable and the game has only one executable,
   select it.
4. If several executables remain, select the first one matched by a Windows
   Steam launch entry.
5. Require the user to choose when no launch entry identifies an executable.

For the Steam API DLL, Kalamata looks for files named `steam_api.dll` and
`steam_api64.dll`. It selects the first candidate inside a `binary` or
`binaries` directory. Without such a candidate, it selects the DLL only when
there is exactly one. Otherwise, the user must choose one.

The selected DLL determines the loader:

- `steam_api.dll` selects `steamclient_loader_x86.exe`.
- `steam_api64.dll` selects `steamclient_loader_x64.exe`.
- No Steam API DLL selects the x64 loader and skips interface generation.

Kalamata also reads the game's Windows Steam launch entries. Their arguments
are shown in the setup review and can be replaced by the user.

## 2. Assemble the new folder

Kalamata builds the new folder in a temporary directory beside the game. It
copies this fixed set of files from GBE Fork's
`release/steamclient_experimental` directory:

```text
ColdClientLoader.ini
GameOverlayRenderer.dll
GameOverlayRenderer64.dll
steamclient.dll
steamclient64.dll
extra_dlls/steamclient_extra_x86.dll
extra_dlls/steamclient_extra_x64.dll
```

It also copies exactly one loader executable:

```text
steamclient_loader_x86.exe
```

or:

```text
steamclient_loader_x64.exe
```

The other loader and unrelated files from the GBE release are not copied.

## 3. Generate Steam interfaces

When a Steam API DLL was selected, Kalamata runs GBE Fork's interface generator
with the original DLL as its input:

```text
generate_interfaces_x64.exe <path-to-selected-steam-api-dll>
```

The generated `steam_interfaces.txt` is placed in
`_ColdClient/steam_settings`. The original Steam API DLL is only read and stays
in its original location.

This step is omitted when the game has no Steam API DLL.

## 4. Configure the loader

Kalamata updates four existing values in the copied `ColdClientLoader.ini`:

```ini
Exe=..\<selected-game-executable>
ExeCommandLine=<selected-launch-arguments>
AppId=<app-id>
DllsToInjectFolder=extra_dlls
```

The executable path is relative to `_ColdClient`, which is why it starts with
`..\`. `ExeCommandLine` is empty when no launch arguments were selected.

Both `steamclient_extra` DLLs are placed in `extra_dlls`. The loader injects
the DLL matching the game process architecture when it starts the game.

## 5. Validate and install

Before replacing the live folder, Kalamata checks that:

- every required GBE file exists;
- exactly one loader executable exists;
- `steam_interfaces.txt` exists when a Steam API DLL was selected;
- the four loader values match the reviewed setup.

The completed folder then replaces `<game-install>/_ColdClient`. Setup
preserves the game's Steam settings and custom files.

## Final folder

An x64 setup with a selected Steam API DLL has this structure:

```text
<game-install>/
└── _ColdClient/
    ├── ColdClientLoader.ini
    ├── GameOverlayRenderer.dll
    ├── GameOverlayRenderer64.dll
    ├── steamclient.dll
    ├── steamclient64.dll
    ├── steamclient_loader_x64.exe
    ├── extra_dlls/
    │   ├── steamclient_extra_x86.dll
    │   └── steamclient_extra_x64.dll
    └── steam_settings/
        └── steam_interfaces.txt
```

An x86 setup contains `steamclient_loader_x86.exe` instead of the x64 loader.
When no Steam API DLL was selected, `steam_interfaces.txt` is absent.

The game is started through the loader executable in `_ColdClient`. Kalamata
builds the folder but does not launch the game.

## Setup changes, core updates, and removal

**Edit ColdClient setup** can change the loader architecture, launch
configuration, and generated interface list.

Updating the ColdClient core copies the fixed GBE runtime files from the new GBE
release. It keeps `ColdClientLoader.ini`, `steam_settings`, the selected loader
architecture, and unrelated files unchanged.

Removing ColdClient deletes its managed files and generated interface list
while leaving Steam settings and custom files in place.
