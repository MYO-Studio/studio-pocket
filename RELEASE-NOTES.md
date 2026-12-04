# Studio Pocket 0.13.0

This release gives the player a **track list**: pick a playlist and see its tracks, carry on where
you left off or start at any track. It also makes the key click quieter, and adds what the desktop
needs to **sort playlists and groups**. This is still a **pre-release**: a lot is untested (below).
Read
[`docs/tested-hardware.md`](https://github.com/MYO-Studio/studio-pocket/blob/v0.13.0/docs/tested-hardware.md) before you write to a player,
and keep the restore copy the installer makes.

## What's new

**Player**

- **Track list.** Centre on a playlist's cover now opens its track list, between the cover and Now
  Playing: the playlist's title and length, a first row that carries on where it was left ("Resume
  Listening", with the track at the right) or plays from the start, and every track with its icon,
  number, title and length. The ring moves through the rows; Centre starts the row and shows Now
  Playing. Back from Now Playing returns to the list, and Back again to the covers.
- While the listed playlist is playing, its first row is **Pause**. Centre on the track that is
  playing only opens Now Playing; it does not restart it.
- A bar along the bottom of the list shows what is playing or paused, with its progress, even when
  it is another playlist.
- **Play on a cover still starts the playlist straight away**, without the list. Play pauses or
  resumes whatever is loaded from any screen, as before.
- Back pressed twice quickly jumps to Now Playing from the track list too.
- **The key click only sounds when a key did something.** A ring step at the end of a list, or Back
  on the home screen, is silent. Click sound is now the player's own setting; the choice already
  made is kept.
- The **All** list follows a chosen order when the library carries one (below).
- The player is 0.13.0 (versionCode 18).

**Library format** (still format version 1; readers that predate these ignore them)

- `library.json`: an entry may carry `addedAt`, when the playlist was first put on the player.
- `groups.json`: `allOrder`, the order of the All list, and a group's `createdAt`.
- The rules are in
  [`docs/architecture/library-format.md`](https://github.com/MYO-Studio/studio-pocket/blob/v0.13.0/docs/architecture/library-format.md).

**Sync engine**

- Records `addedAt` for a playlist that is new to the player, and carries it forward when the
  playlist is sent again, updated, or moves between the player's storage and its memory card. A
  playlist put on before this release has no date.

**Installer and transcoder**

- No changes since 0.12.0. `studio-pocket-transcode` is 0.13.0 so its version matches the release.

## What was tested

On the test Y2 (stock 3.2.8, with a 32 GB FAT32 memory card), on 2026-12-04, with a release-key-signed
build of this player code and the desktop app's matching branch:

- **The track list** on the real screen and wheel: opening a list, moving through it (with no click
  at either end), starting a track, Back from Now Playing, the bar along the bottom, and the first
  row as Resume, Play and Pause.
- **Resume from the list** with the Y2's own audio.
- **The key click** only for keys that did something, with the earlier Click sound choice kept.
- **All in a chosen order**, with playlists on the memory card mixed in with the player's own.
- **A newly sent playlist gets its date** (`addedAt`), and the desktop sorts by it.
- **A memory-card playlist's track list** when the card is pulled out.

Also:

- The track list was driven on the 480×360 emulator through the same cases, plus Centre on the
  playing row and a one-track playlist.
- Every package's tests pass on the tagged commit, and the player's unit tests and lint pass in CI.

## What was not tested

- **The 0.13.0 APK itself on a player.** The build installed for the tests above had the same code
  with the 0.12.0 version number.
- `addedAt` kept across a move between the player's storage and its memory card (unit-tested only).
- Everything listed as untested for 0.12.0 that has not been tried since: an exFAT card, a card
  from another player, a 3.2.8 player other than the test player, Windows and Linux for the
  installer, stock firmware 3.2.1, and interrupting a write to the player.

## The files

| File | What it is |
|---|---|
| `StudioPocket-0.13.0.apk`, `player.json` | The player, signed with the release key, and its version, size and SHA-256 |
| `studio-pocket-firmware-tools-0.13.0.tgz`, `studio-pocket-library-format-0.13.0.tgz`, `studio-pocket-sync-engine-0.13.0.tgz` | The packages, as `pnpm pack` builds them |
| `mtkclient-macos-arm64.tar.gz` (Apple silicon), `mtkclient-macos-x64.tar.gz` (Intel), `mtkclient-windows-x64.tar.gz` | mtkclient with the Studio Pocket patches, frozen into a standalone program, without MediaTek's download agent (fetched on first use, below) |
| `e2fsprogs-macos-universal.tar.gz`, `e2fsprogs-linux-x64.tar.gz`, `e2fsprogs-windows-x64.tar.gz` | `debugfs`, `e2fsck` and `dumpe2fs` |
| `transcode-macos-universal.tar.gz`, `transcode-linux-x64.tar.gz`, `transcode-windows-x64.tar.gz` | `studio-pocket-transcode`, the Ogg Opus to MP3 converter |
| `mtkclient-source.tar.gz`, `e2fsprogs-1.47.4.tar.gz`, `e2fsprogs-cygwin-src.tar.gz`, `libusb-<version>-source.tar.bz2`, `mp3lame-sys-<version>-source.tar.gz` | The corresponding source of the GPL and LGPL code in the bundles (the last is the crate LAME is compiled from, checked against `tools/transcode/Cargo.lock`) |
| `sbom-*.spdx.json` | An SPDX software bill of materials for each bundle |
| `SHA256SUMS` | The SHA-256 of every file above |

Check what you downloaded, in the folder you downloaded it to:

```bash
shasum -a 256 -c --ignore-missing SHA256SUMS     # Linux: sha256sum -c --ignore-missing SHA256SUMS
```

Check that the APK was signed with the release key: its signing certificate's SHA-256 digest must be

```
c1a8d7e7f71a3fc07e2fb830c79338aa927ca2092ca9305734db5b60fa0de8fe
```

([`release/signing-certificate.sha256`](https://github.com/MYO-Studio/studio-pocket/blob/v0.13.0/release/signing-certificate.sha256) in the repository). `scripts/check-apk-signer.sh
StudioPocket-0.13.0.apk` compares it for you; do not install an APK whose digest differs.

## The first install downloads one file

The first time it reads or writes a player, `studio-pocket-firmware` downloads MediaTek's download
agent (`MTK_AllInOne_DA_mt6590.bin`, the program mtkclient loads into the player) from upstream
mtkclient at the commit the bundles are built from, checks it against the SHA-256 in
[`packages/firmware-tools/src/da-pin.json`](https://github.com/MYO-Studio/studio-pocket/blob/v0.13.0/packages/firmware-tools/src/da-pin.json) and keeps it in
the firmware dir. This project does not distribute it. Offline, point `STUDIO_POCKET_DA_FILE` at a copy
you fetched yourself; the [README](https://github.com/MYO-Studio/studio-pocket/blob/v0.13.0/README.md#the-first-flash-downloads-one-file) says how.

## Licences

Studio Pocket's own code is licensed under **GPL-3.0-only** (see `LICENSE`), or under a commercial
licence from the copyright holder (`COPYING.commercial`). The player APK and the tool bundles also
contain third-party components under their own licences: they are listed in
[`docs/licensing/third-party.md`](https://github.com/MYO-Studio/studio-pocket/blob/v0.13.0/docs/licensing/third-party.md), the APK carries the GPL-3.0 and their notices (shown on
the player under Settings > About > Licences), and each bundle carries them in its `licences/` folder
and `BUNDLE-INFO.json`. The corresponding source of the GPL and LGPL code in the bundles is attached to
this release. No file in this release contains MediaTek's download agent or any device maker's
preloader image: the bundles and the attached mtkclient source leave mtkclient's `Loader/` folder out,
the download agent is fetched on first use as above, and the Y2 needs no preloader.
