# On-device library format (version 1)

A computer writes it (through the sync engine, for example with `studio-pocket-sync`), the player
reads it, and the sync engine keeps it consistent. The
TypeScript source of truth is `packages/library-format/src/{types,validate,complete}.ts`; the
Kotlin mirror is `apps/player/.../library/{LibraryParser,LibraryLoader}.kt`. Both are tested
against the same fixtures in `packages/library-format/fixtures/`. Any change here is a
`formatVersion` bump, and the player refuses versions it does not understand.

## Layout on the USB volume

```
STUDIOPOCKET/
  device.json              identity marker (the computer or the player creates it; only the player's playerVersion is ever updated)
  library.json             index of playlists that are complete; replaced atomically, last
  sync.lock                present only while a computer is writing (hint, not a gate)
  playlists/<id>/
    update.lock            present only while this playlist's replaced files are being switched in (a gate)
    manifest.json          playlist + track list; written after every track file
    cover.jpg              optional, any size; player scales on load
    icon.png               optional 16x16 pixel icon
    tracks/<trackId>.mp3   or .m4a; MP3 and AAC only (KitKat cannot decode Opus; convert it to MP3 first)
  state/<id>.json          resume position, written by the player only; the sync engine preserves it
  groups.json              optional: playlist groups, written by the computer only (see below)
  groups/<name>.png        optional 16x16 group icons
  groups/<name>.jpg        optional group pictures, already card-shaped
  recent.json              optional: last played playlists, written by the player only
```

Every file that is being written has a `.part` suffix until it is complete, then is renamed.
Readers ignore `.part` names; the sync engine deletes them.

## Files

### `library.json`

```json
{
  "format": "studiopocket-library", "formatVersion": 1,
  "generatedAt": "2026-10-18T12:00:00Z", "generator": "studio-pocket-sync",
  "playlists": [
    { "id": "bedtime", "title": "Bedtime stories", "dir": "playlists/bedtime",
      "trackCount": 3, "totalBytes": 73872,
      "manifestSha256": "<sha256 of playlists/bedtime/manifest.json>",
      "addedAt": "2026-12-04T15:30:00Z" }
  ]
}
```

`dir` must equal `playlists/<id>`. Order is display order (All's, unless `groups.json` has an
`allOrder`).

`addedAt` (optional, added 0.13.0) is when the playlist was first put on this player. The writer
sets it when a playlist is new to the player and carries it forward unchanged when the playlist is
sent again or moves between the player's storage and its memory card. A playlist put on before
0.13.0 has none; readers treat that as "not known". The player does not use it; it is there so the
desktop can sort by date added.

### `playlists/<id>/manifest.json`

```json
{
  "format": "studiopocket-playlist", "formatVersion": 1,
  "id": "bedtime", "title": "Bedtime stories", "author": "Mum",
  "source": { "kind": "yoto-myo", "cardId": "…", "updatedAt": "…" },
  "cover": "cover.jpg", "icon": "icon.png",
  "tracks": [
    { "id": "ch1", "title": "Chapter one", "file": "tracks/ch1.mp3",
      "durationMs": 3056, "sizeBytes": 18564, "sha256": "…", "mimeType": "audio/mpeg" }
  ]
}
```

`author`, `source`, `cover` and `icon` are optional (`cover`/`icon` may be `null`). `source.kind`
is `local` (what `studio-pocket-sync` writes) or `yoto-myo`. `file`
must be `tracks/<name>`. `mimeType` is one of `audio/mpeg`, `audio/mp4`, `audio/aac`.

### `state/<id>.json`

```json
{ "format": "studiopocket-state", "formatVersion": 1,
  "playlistId": "bedtime", "trackIndex": 1, "positionMs": 1500, "updatedAt": "…" }
```

From 0.8.0 the player adds `"finished": true` when a playlist plays through to its end (the
position is then track 0 at 0 ms, ready to start again), and drops it at the next save once it plays
again. The cover shows a finished playlist with a full bar and a tick. Older players ignore the field;
readers treat anything but `true` as not finished.

Also from 0.8.0, `"mode"` holds the playlist's own play mode, chosen on Now Playing by holding Centre:
`"repeat-all"`, `"repeat-one"` or `"shuffle"`; absent means normal, and readers treat an unknown name
as normal. Shuffle stores no order: each next track is picked at random when it is needed.

### `device.json`

```json
{ "format": "studiopocket-device", "formatVersion": 1, "deviceId": "<uuid>",
  "createdAt": "…", "createdBy": "studio-pocket-sync", "playerVersion": "0.2.0" }
```

From 0.5.0 the player keeps `playerVersion` current on every start, rewriting only that field
(by `.part` + rename over the old file). Before 0.5.0 it was written only when the player created
the marker, so an absent or older value means "older than 0.5.0".

## Rules

| Rule | Why |
|---|---|
| ids: `[a-z0-9][a-z0-9-]{0,39}`; file names: `[A-Za-z0-9][A-Za-z0-9._-]{0,99}` | FAT is case-insensitive and has odd rules for long names; keep everything ASCII and short. |
| Titles ≤ 200 chars, ≤ 500 tracks per playlist | Bounded memory on a 1 GB device. |
| A playlist is **complete** iff `manifest.json` parses, every track exists with exactly `sizeBytes` | The size check is what hides interrupted copies (and `update.lock` hides an interrupted switch-over); the player does not hash (too slow). The writer can hash after a sync. |
| `library.json` lists only complete playlists and is written last via `.part` + rename | A reader never sees a half-written index. A sync interrupted anywhere leaves the previous index valid. |
| `update.lock` is a gate | Written in a playlist folder before the first replacement `.part` is renamed live (only when the update replaces existing files), removed after the manifest is written. The library checks (`checkLibrary`) and the player hide a playlist while it exists, because an interruption between two same-size renames is invisible to the size checks. The next sync sees the old manifest, recopies the replaced tracks, and clears the marker for every added or updated playlist. |
| `sync.lock` is a hint | The player keeps working if a sync was interrupted; it just shows a "sync in progress" note. |
| `state/` is player-owned | The sync engine never writes it and only deletes entries for playlists it removes. |
| Missing artwork is non-fatal | Playlists still play. |

## Sync algorithm (packages/sync-engine)

1. `planTransfer(root, { send, remove })`: diff each sent playlist per file by size (optionally SHA-256); delete only the ids in `remove`; every other playlist on the player is a `keep` marked `untouched` and is never written. Result: add / update / keep / remove per playlist, bytes to copy, stray `.part` files.
2. `applySync(plan)`: remove strays (so their space counts), check free space (bytes to copy + 16 MB reserve), write `sync.lock`, delete removed playlists (+ their state), copy each file to `<name>.part`, then switch over per playlist: rename each `.part` to its live name and write `manifest.json` last; re-check each playlist from disk, write `library.json` from the complete ones, remove `sync.lock`, then remove files the new manifests no longer name. Replacement copies (a file whose size, recorded hash or content changed) stay `.part` until the switch; a file with no live predecessor (a new playlist or track) is renamed live right after its copy, so an interrupted first sync resumes. A cancelled or unplugged run can leave hidden `.part` files for replaced tracks until the next sync.
3. A sync interrupted while copying leaves the previous version of every playlist playable (except playlists being removed in that run). The switch-over for a playlist is a few renames; interrupted there, `update.lock` (written before the first rename of an update that replaces live files, removed after the manifest) is still present, so the player's loader and `checkLibrary` hide that playlist whatever the sizes. The next sync plans it as an update, removes stray `.part` files, recopies that playlist's replaced tracks and clears the marker.
4. Re-running after an interruption copies only what is missing.

Tests cover fresh sync, no-op resync, interruption mid-copy with the old index staying
valid, abort and resume, manifest-only updates, re-copy on size change, removal with state
cleanup, and insufficient storage.

### Track icons (added 2026-10-19, still format version 1)

A track may carry an optional `icon`: a relative path `icons/<name>.png` inside the playlist
folder, a 16×16 PNG. The field is optional and additive, so readers that predate it ignore it; a
missing or unreadable icon file is non-fatal (the completeness check reports it as `(non-fatal)`
and the player draws its built-in note glyph), so a writer should never fail a sync because an icon
could not be fetched. Validation: same file-name rules as covers, and the path must be under
`icons/`.

### Playlist groups (added 2026-10-21, still format version 1)

Two optional root files, additive like track icons, so `formatVersion` stays 1 and players older
than 0.5.0 ignore them. TypeScript: `GROUPS_FILE`, `GROUPS_DIR`, `RECENT_FILE`, `validateGroups`,
`validateRecent` in `packages/library-format`; Kotlin: `library/Groups.kt`, `library/RecentStore.kt`.
Fixtures: `fixtures/library/STUDIOPOCKET/{groups.json,groups/,recent.json}` and
`fixtures/invalid/{groups,recent}-*.json`.

`groups.json` is written by the computer only, atomically (`.part` + rename):

```json
{
  "format": "studiopocket-groups", "formatVersion": 1,
  "updatedAt": "2026-10-22T07:00:00Z", "generator": "<writer>/0.x",
  "groups": [
    { "id": "g-1a2b3c4d", "title": "Bedtime", "icon": "groups/g-1a2b3c4d.png",
      "iconRef": "yoto:<mediaId>", "playlists": ["yoto-abc", "local-3f9a2c1b7d"] }
  ]
}
```

| Rule | Why |
|---|---|
| ≤ 30 groups; `id` is an id (as above), unique, and not `recent` or `all` | Bounded on the device; the player's system groups need those names. |
| `title` 1–40 chars | A label under a group's tile on a 2.4" screen. |
| `icon` optional (absent or `null` = the player's folder glyph); must be `groups/<file name>` | Same file-name rules as covers. A missing or unreadable file is non-fatal. |
| `iconRef` optional string ≤ 100, ignored by the player | Lets the writer record which icon was picked (for example `yoto:<mediaId>`). |
| `playlists`: ids, unique within the group, and a playlist is in at most one group | Folder semantics. The validator rejects a playlist in two groups; the player lets the first win. |
| Ids not in `library.json` are allowed | Removing a playlist never breaks groups. A writer takes a playlist's id out of its group when it removes the playlist, prunes ids its own edit names that aren't on the player, and keeps ids the saved file had that it can't see (they may be on a memory card that isn't connected). |
| Order of `groups` is order on the player; order of `playlists` is the group's cover-flow order | Explicit, set by the writer. |
| `createdAt` optional (added 0.13.0), ignored by the player | When the group was made, so the desktop can sort groups by it. A group made before 0.13.0 has none. |
| `allOrder` optional (added 0.13.0): unique playlist ids, the order of the All list | All is otherwise in library order (the player's storage, then its card), which is the order things were sent. Named playlists come first in this order; the rest follow in library order; ids not on the player are skipped. It lives here, not in `library.json`, because All spans both volumes and this file is on the player's own storage. A player that predates it ignores it. |
| `display`, `image`, `covers` optional | How the group's tile looks; see below. |

#### How a group's tile looks (added 2026-11, still format version 1)

Three optional fields per group. Players that predate them ignore them and show the icon.

```json
{ "id": "g-1a2b3c4d", "title": "Bedtime", "icon": "groups/g-1a2b3c4d.png",
  "playlists": ["yoto-abc", "local-3f9a2c1b7d", "local-77e0"],
  "display": "covers", "image": "groups/g-1a2b3c4d-image.jpg", "covers": ["local-77e0", "yoto-abc"] }
```

| Field | Rule | On the player |
|---|---|---|
| `display` | A string. `icon` (the default when absent), `image`, `covers` or `recent`. An unknown string reads as `icon`. | Picks the tile below. |
| `image` | Optional, `null` or `groups/<file name>`, same file-name rules as covers. A JPEG or PNG already cropped to the card shape: portrait, width ÷ height 0.63, about 252×400, at most 512 px on the long edge. The player crops to fill, so other shapes still show, cut down. | A missing or unreadable file is non-fatal. |
| `covers` | Optional, at most 3 playlist ids, unique, each also in this group's `playlists`. The first is the top card. | Covers of playlists not on the player, or with no cover, are skipped. |

What each `display` draws:

- `icon`: the group's icon (or the folder glyph) on one card. No stack.
- `image`: `image` on one card, no stack. Without a usable `image` it falls back to `icon`.
- `covers`: a stack of `image` (if set) on top, then the `covers`, up to 3 cards in all.
- `recent`: a stack of `image` (if set) on top, then the group's playlists in Recent order (most
  recently played first), then its others in group order, up to 3 cards in all.

The built-in Recent and All tiles are always stacks of their first 3 playlists' covers. A stack
holds only real pictures: a playlist without a cover gets no card, so a stack can be 1–3 cards,
and one with nothing to show falls back to the icon. When the selected tile has rested for half a
second, a stack of two or more fans out; a single card never does.

The desktop writes the picture as `groups/<groupId>-image.jpg` and deletes files in `groups/` that
no group refers to when it saves. A hand-written file can use any name under `groups/`.

`recent.json` is written by the player only (atomically) and preserved by the sync engine, like
`state/`:

```json
{ "format": "studiopocket-recent", "formatVersion": 1, "updatedAt": "…", "playlists": ["yoto-abc", "local-1"] }
```

The player moves a playlist to the front whenever it starts playing it and keeps 5. Readers
accept up to 20 unique ids and show the first 5 that are on the player. It is a list rather than
a sort of `state/*.json` timestamps because the Y2 has no network time and its clock can go
backwards after a flat battery.

Validation is strict on the computer and tolerant on the player. `checkLibrary` returns the parsed
`groups` and `recent` (null when absent or invalid) and reports a bad file or a missing group icon
or picture as a `(non-fatal)` problem; a bad `groups.json` never hides a playlist. The player skips a
malformed group or id rather than the whole file, cuts a long title, treats a bad icon or picture
path as none, drops `covers` ids that are not in the group (keeping the first 3), and treats a file it cannot read, or a newer `formatVersion`, as no groups. The sync
engine's stray clean-up and `applySync` never touch `groups.json`, `groups/` or `recent.json`
(only root-level `.part` files, which are interrupted writes).

On the player: the home screen is Recent, the user's groups that have something on the player
(in file order), then All. With no such group it shows the flat cover flow as before.

### Memory card (added 2026-11-14, still format version 1)

The Y2's microSD card carries a second `STUDIOPOCKET/` with the same layout, holding the playlists
stored on the card.

| Rule | Why |
|---|---|
| `device.json` may carry `"storage": "internal"` or `"card"`; absent = internal | Lets the desktop tell the two drives apart. Older readers ignore the field. |
| The card's marker has the internal marker's `deviceId` | That is the pairing. A card whose `deviceId` differs belongs to another player and is not shown. |
| Each volume's `library.json` lists only playlists on that volume (`dir` stays `playlists/<id>`) | Each volume is a self-contained library, written with the same guarantees as before. |
| A playlist lives on one volume; if found on both, the internal copy is shown and the next sync removes the other | An interrupted move leaves a duplicate rather than nothing. |
| `state/`, `recent.json`, `groups.json` and `groups/` live on internal only, and may name card playlists | The card can be removed; positions and groups survive it. |
| `sync.lock` on either volume shows the "sync in progress" note | Either half may be mid-write. |

The player creates the card's marker when it finds a card without one (same `deviceId`, `"storage":
"card"`); the desktop can also adopt a drive as a player's card. A player that predates this shows
only the internal half.
