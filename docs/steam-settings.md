# Steam settings folder

`steam_settings` is the per-AppID configuration directory for GBE Fork. The
format reference is the `steam_settings.EXAMPLE` directory distributed with
[`emu-win-release-vs26.7z`][vs26]; resolve ambiguities against the runtime reader.
The standalone generator uses Kalamata's anonymous Steam session and public
endpoints without reading a local Steam installation.

## Generate settings

Install GBE Fork from **Settings → ColdClient dependencies** in the Windows
build. Under **Settings → Steam settings**, enter an AppID and choose a folder.
Kalamata writes `<folder>/<AppID>/steam_settings`. Sign in to Steam in that
panel to also fetch typed stats, progress rules, and translated achievement text.

For anonymous generation from the terminal:

```sh
bun run steam-settings 981750 ./generated/981750 "/path/to/Kalamata/user-data"
```

Use **Open user data folder** in Settings to find the app channel's user-data
directory. The CLI writes `steam_settings` directly inside the output directory
you pass to it.

## Base files and optional metadata

- **`steam_appid.txt`:** Decimal AppID on one line. An unknown or inaccessible
  AppID is an error.
- **Assets:** Copy the installed release's account avatars, controller glyphs,
  Roboto font, and overlay sounds to the same paths used by GSE Tools, including
  the font and sound license files. Regeneration fills in missing assets and
  preserves existing replacements.
- **`supported_languages.txt`, `depots.txt`:** One deduplicated Steam language
  token or numeric depot ID per line. Use Kalamata's recorded installed depots in
  mount order when available; otherwise use the base app's depot list without
  adding depots from separate DLC apps. GBE reports these IDs as installed.
- **`branches.json`:** Array of branch objects: `name` and, where available,
  `description`, `protected`, `build_id`, and `time_updated`. Put `public` first
  when present.
- **`controller/<action-set>.txt`:** One file per supported action set from a
  public Xbox 360 or Xbox One VDF retrieved through published-file details.
  Write `action=control[,control][=mode]` lines. Use one compatible layout per
  app; warn about unavailable or unsupported mappings without failing base
  generation.
- **`steam_interfaces.txt`:** Optional legacy interface list derived from the
  installed game's Steam API library when ColdClient needs it. See
  [GBE's interface tool][interfaces].

Omit optional files or fields when there is no reliable source. Other VS26
inputs, such as `leaderboards.txt` and mod definitions, are title-specific
configuration rather than required output for every AppID.

## INI settings and GBE defaults

The generator starts from the four INI examples in the active GBE Fork
release. The GBE values below refer to the [VS26 reference][vs26]. A runtime
default is what GBE uses when no setting is supplied; some examples set a
different value.

| File               | Section and key                                                        | Kalamata value                                                                        | GBE baseline                                                                          |
| ------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `configs.main.ini` | `[main::general] enable_account_avatar`                                | `1`                                                                                   | `0`                                                                                   |
|                    | `[main::general] crash_printer_location`                               | `./EMU_CRASHES.txt`                                                                   | Empty at runtime; example shows a sample path                                         |
|                    | `[main::connectivity] disable_lan_only`                                | `1`                                                                                   | `0`; only used by experimental Windows builds                                         |
|                    | `[main::misc] disable_steamoverlaygameid_env_var`                      | `1`                                                                                   | `0`                                                                                   |
|                    | `[main::misc] free_weekend`                                            | `1`                                                                                   | `0`                                                                                   |
|                    | `[main::misc] steam_game_stats_reports_dir`                            | Empty                                                                                 | Empty at runtime; example shows a sample path                                         |
| `configs.user.ini` | `[user::general] account_name`                                         | `gse_user`                                                                            | `gse orca`                                                                            |
|                    | `[user::general] account_steamid`                                      | `76561197960287930`                                                                   | Same as the example; GBE generates and saves a global ID if no valid ID is configured |
|                    | `[user::general] language`                                             | English if supported, otherwise the first listed language; English if none are listed | `english`                                                                             |
|                    | `[user::saves] local_save_path`                                        | Empty                                                                                 | Empty at runtime; example shows a sample path                                         |
| `configs.app.ini`  | `[app::general] purchase_date`                                         | Empty                                                                                 | Absent from the example and unused by the VS26 settings parser                        |
|                    | `[app::dlcs] unlock_all`                                               | `0`                                                                                   | Same as the example; runtime default is `1`                                           |
|                    | `[app::dlcs]` numeric AppID entries                                    | Steam DLC IDs and names; comments out sample IDs                                      | Example contains sample DLC IDs                                                       |
|                    | `[app::controller] steam_input`                                        | `1` when a compatible layout has action sets; otherwise `0` for a fresh export        | `0`                                                                                   |
|                    | `[app::controller] type`                                               | `XBOX360` or `XBOXONE` from the layout                                                | `XBOX360`                                                                             |
|                    | `[app::cloud_save::win]` and `[app::cloud_save::linux]` `dirN` entries | Steam save paths; comments out sample paths                                           | Example contains sample paths                                                         |
|                    | `[app::paths]` numeric AppID entries                                   | Sample entries commented out; no install-path overrides generated                     | Example contains sample paths                                                         |

For DLC names, the generator falls back to the Steam Store, then any saved name
for DLC Steam still lists, then `Unknown Steam app <AppID>`. If controller
metadata is unavailable during a refresh, the previous settings and bindings
are kept. The generated `account_name` and `account_steamid` are emulator
settings, independent of the Steam sign-in used to fetch stats.

Cloud-save paths use Steam's UFS platform filters, root overrides, and path
transformations with VS26 root and account placeholders. The VS26 defaults
for `branch_name=public`, `is_beta_branch=0`,
`create_default_dir=0`, and `create_specific_dirs=0` are inherited. The last two
flags only control whether GBE creates directories on startup; they do not
enable or disable Steam Cloud sync.

`configs.overlay.ini` is copied unchanged. Its VS26 example keeps the
experimental overlay off and sets `Font_Override=Roboto-Medium.ttf` and
`Font_Size=20.0`; GBE's documented runtime defaults for those font settings are
no override and `16.0`.

## Achievements

`achievements.json` is an array of entries. Each entry's `name` is its exact
Steam API identifier. Use Steam Community's `/achievements/<AppID>?l=english`
page and its embedded `schema_v2` data for the live list. Validate the AppID and
reject duplicate identifiers.

- `displayName` and `description` are strings or maps keyed by Steam language
  tokens. Merge translations from the signed-in stats schema by exact API ID
  and use the fresh English Community text when available. VS26
  falls back to English, then another available language,
  then the `token` value.
- `hidden` is written as `"0"` or `"1"`; VS26 also accepts numbers.
- `icon` and `icon_gray` point to unlocked and locked PNG/JPEG files relative to
  `steam_settings`, directly under `img/`. `icongray` is a legacy alias.
  Deduplicate downloads and use the bundled unlocked and locked placeholders
  when Steam omits an icon or returns HTTP 404 or 410 for it. Keep prior files
  on transient refresh errors. A successful refresh replaces the old
  `img/kalamata-achievements/` directory and keeps unrelated images.
- `unlock_percentage` is an optional number from 0 to 100. Join
  `GetGlobalAchievementPercentagesForApp/v2` by achievement API name, or use the
  Community page's embedded `globalpercentages` joined by `internal_key`.
  If neither source supplies a rate for an achievement, retain its last known
  rate when available.
- `progress` links an achievement to an actual stat. For a `statvalue` rule,
  emit `value.operation`, `value.operand1` (the stat's API name), and `min_val`
  and `max_val` as numeric strings. For example, Portal's
  `PORTAL_TRANSMISSION_RECEIVED` uses `PORTAL_TRANSMISSION_RECEIVED_STAT` with
  bounds `"0"` and `"26"`. Public bounds alone do not identify a trigger.

Community grouping, internal keys, and schema version are source metadata; they
are not VS26 achievement fields. See the [runtime achievement reader][ach-reader]
and [Achievements' Community parser][community] for reference.

## Stats and inventory

- **`stats.json`:** Array of objects with `name`, `type`, `default`, and `global`.
  Validate the AppID in Valve's binary KeyValues. Type `1`/`INT` maps to
  `int`, `2`/`FLOAT` to `float`, and `3`/`AVGRATE`
  to `avgrate`; type `4`/`ACHIEVEMENTS` contains achievement bits. Keep the
  actual defaults and serialize defaults and totals as numeric strings. Use
  `"0"` for an unavailable global total. Query `GetGlobalStatsForGame/v1`
  only for known, aggregated stats. The public host can return totals without
  a key, but it does not supply stat definitions.
- **Stats sources:** [GSE Tools][gse-source] tries `ClientGetUserStats` with
  candidate game-owner IDs and archives the returned schema inside
  `steam_misc/app_backup/app_backup.zip`. Kalamata uses the same schema request
  with its own Steam sign-in, trying the signed-in account first and public
  owner candidates if needed. The desktop generator uses a refresh token saved
  in the OS credential store and prompts for sign-in again if the token expires.
  Public metadata still uses the anonymous session.
  Anonymous probes of `ClientGetUserStats` and
  `Player.GetUserStats` did not return schemas for Forza Horizon 6, The Last
  of Us Part II Remastered, Cat Quest III, or Portal 2. Steam's
  [documented stats API][steam-stats] omits stat types and can lose defaults.
  The terminal command stays anonymous. Both entry points preserve existing
  `stats.json` and the progress rules and translations of matching achievement
  API names when the schema is unavailable. If a valid schema omits a public
  achievement, preserve its existing progress rule while the linked stat is
  still present. See the [VS26 stats reader][stats-reader] for the output
  contract.
- **`items.json`:** Optional inventory definitions keyed by Steam item
  definition ID, with item attributes in the VS26 format. Inventory uses a
  separate source from product info and stats: like [GSE's successor][inventory],
  Kalamata resolves an item-definition digest with `Inventory.GetItemDefMeta`
  and then fetches `GetItemDefArchive`, using the anonymous session. If no
  catalog is available, retain any existing inventory files for the same AppID.
  Generate `default_items.json` with one of each validated item definition when
  there is no previous starting inventory. Preserve an existing file so
  user-edited quantities survive regeneration.

## Publication and validation

Build the new settings in a staging directory next to the destination and
validate downloaded achievement images before publishing. A per-output lock
at `installations/<output-path-hash>/steam-settings.lock` in Kalamata's user
data serializes writes. Desktop and CLI runs targeting the same output must
use the same user-data directory. A retry recovers an interrupted publication
before fetching fresh metadata. On same-AppID regeneration, retain unmanaged
files and custom or edited controller bindings.
Kalamata only replaces a nonempty `steam_settings` directory when its
`steam_appid.txt` matches the requested AppID.
If an older interrupted run left a staging directory without an ownership
marker, generation leaves it untouched and reports its location.
Keep existing optional data on a failed refresh, including richer achievement
fields when their source is unavailable. A successful achievement refresh
replaces the catalog and its managed images. A confirmed empty schema removes
them; base product info must succeed first, since a Community page can return
HTTP 200 with an empty list even for a nonexistent AppID.

Use Crystar (`981750`) for the VS26 controller examples, Portal (`400`) for a
stat-linked achievement, Portal 2 (`620`) for typed defaults and localization,
Cities: Skylines (`255710`) for `avgrate`, Celeste (`504230`) for hidden
achievements and aggregate stats, and Hollow Knight (`367520`) for missing
locked icons. Verify the generated folder with the VS26 runtime on Windows as
well as against the examples and reader source.

[vs26]: https://github.com/Detanup01/gbe_fork/tree/release-2026_09_27/post_build/steam_settings.EXAMPLE
[interfaces]: https://github.com/Detanup01/gbe_fork/blob/release-2026_09_27/post_build/README.generate_interfaces.md
[ach-reader]: https://github.com/Detanup01/gbe_fork/blob/release-2026_09_27/dll/steam_user_stats.cpp
[community]: https://github.com/PSerban93/Achievements/blob/7611e3f4e13e2ee2742dca4720ce2a2f1c9c3828/utils/steam-community-schema.js
[gse-source]: https://github.com/alex47exe/gse_fork_tools/blob/5bc8f65c1253d26abb8f16205273014e4a0d973a/generate_emu_config_old/generate_emu_config.py#L339-L425
[steam-stats]: https://partner.steamgames.com/doc/webapi/ISteamUserStats
[stats-reader]: https://github.com/Detanup01/gbe_fork/blob/release-2026_09_27/dll/settings_parser.cpp
[inventory]: https://github.com/otavepto/gen.emu.sharp/blob/5b4029228e5326a07578a1e3a6038fdfdcb9d585/gen.emu.cfg/SteamNetwork/CustomMsgHandler/InventoryCustomHandler.cs
