# Studio Pocket 0.12.0

This release adds **memory card storage**: a Y2 with a microSD card in it shows the playlists on the
card alongside the ones on its own storage, as one library. This is still a **pre-release**: a lot is
untested (below). Read
[`docs/tested-hardware.md`](https://github.com/MYO-Studio/studio-pocket/blob/v0.12.0/docs/tested-hardware.md) before you write to a player,
and keep the restore copy the installer makes.

## What's new

**Player**

- **Memory card.** The player finds a mounted microSD card and pairs it with itself by writing
  `STUDIOPOCKET/device.json` on it (the player's own `deviceId`, and `"storage": "card"`). A card
  that already carries another player's marker is left alone and not shown.
- Playlists on a paired card appear on the home screen after the ones on the player's own storage.
  A playlist found on both shows the copy on the player's own storage.
- A playlist on the card stops when the card is ejected, pulled out or shared over USB, including
  with the screen off. Resume positions, groups and recents stay on the player's own storage, so
  they survive the card being removed.
- Settings → About shows the card: "Card: none", "Card: not in use" for a card that is not paired,
  or its free space. The diagnostics screen shows the card's path, state, pairing and playlist count.
- The player now holds the `WRITE_MEDIA_STORAGE` permission, which Android 4.4 needs before a system
  app may write to the card.
- The player is 0.12.0 (versionCode 17).

**Library format** (still format version 1)

- `device.json` may carry `"storage": "internal"` or `"card"`; absent means internal. The memory
  card rules are in
  [`docs/architecture/library-format.md`](https://github.com/MYO-Studio/studio-pocket/blob/v0.12.0/docs/architecture/library-format.md).

**Sync engine**

- One library across the player's storage and its card: `checkPlayer`, `planAcross` and
  `applyAcross` decide which volume each playlist goes to (the player's own storage while it fits,
  then the card), move a playlist that no longer fits where it is, and keep a reserve free on each.
- Entries in `playlists/` that are not playlist folders (macOS's `._` files, for one) are ignored.

**Installer and transcoder**

- No changes since 0.11.0. `studio-pocket-transcode` is 0.12.0 so its version matches the release.

## What was tested

On the test Y2 (stock 3.2.8), on 2026-12-01, with a release-key-signed build of this player code and
a 32 GB microSD card formatted FAT32 with a master boot record:

- With the card in, the Y2 shares **two** drives over USB: its own storage and the card.
- Settings → About and the diagnostics screen show the card, and the player wrote the card's
  `device.json` itself.
- The desktop app (its memory card branch, with this release's packages) showed the card under the
  player, and a send of many playlists placed the ones that did not fit on the player onto the card.
- Every package's tests pass on the tagged commit, and the player's unit tests pass in CI.

## What was not tested

- **The 0.12.0 APK itself on a player.** The build installed for the tests above had the same player
  code with the 0.11.0 version number.
- **Playing a playlist from the card**, and **pulling the card out during playback** or putting it
  back, were not recorded as tested.
- **Moving a playlist between the player and its card**, and **removing a playlist from the card**.
- **An exFAT card** (how 64 GB and larger cards are sold). Android 4.4 may not mount one; expect to
  have to format the card as FAT32.
- **A card that already holds another player's library**, and more than one card.
- The card used had a damaged file system before it was reformatted; no second card was tried.
- **Restore** and **upgrading** on a 3.2.8 player beyond the upgrade used to install the test build.
- **A 3.2.8 player other than the test player.**
- **Windows** and **Linux** for the installer, every part. They are built and unit-tested in CI only.
- Stock firmware 3.2.1, more than one player, a player with a different partition layout, and
  interrupting a write to the player.

## The files

| File | What it is |
|---|---|
| `StudioPocket-0.12.0.apk`, `player.json` | The player, signed with the release key, and its version, size and SHA-256 |
| `studio-pocket-firmware-tools-0.12.0.tgz`, `studio-pocket-library-format-0.12.0.tgz`, `studio-pocket-sync-engine-0.12.0.tgz` | The packages, as `pnpm pack` builds them |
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

([`release/signing-certificate.sha256`](https://github.com/MYO-Studio/studio-pocket/blob/v0.12.0/release/signing-certificate.sha256) in the repository). `scripts/check-apk-signer.sh
StudioPocket-0.12.0.apk` compares it for you; do not install an APK whose digest differs.

## The first install downloads one file

The first time it reads or writes a player, `studio-pocket-firmware` downloads MediaTek's download
agent (`MTK_AllInOne_DA_mt6590.bin`, the program mtkclient loads into the player) from upstream
mtkclient at the commit the bundles are built from, checks it against the SHA-256 in
[`packages/firmware-tools/src/da-pin.json`](https://github.com/MYO-Studio/studio-pocket/blob/v0.12.0/packages/firmware-tools/src/da-pin.json) and keeps it in
the firmware dir. This project does not distribute it. Offline, point `STUDIO_POCKET_DA_FILE` at a copy
you fetched yourself; the [README](https://github.com/MYO-Studio/studio-pocket/blob/v0.12.0/README.md#the-first-flash-downloads-one-file) says how.

## Licences

Studio Pocket's own code is licensed under **GPL-3.0-only** (see `LICENSE`), or under a commercial
licence from the copyright holder (`COPYING.commercial`). The player APK and the tool bundles also
contain third-party components under their own licences: they are listed in
[`docs/licensing/third-party.md`](https://github.com/MYO-Studio/studio-pocket/blob/v0.12.0/docs/licensing/third-party.md), the APK carries the GPL-3.0 and their notices (shown on
the player under Settings > About > Licences), and each bundle carries them in its `licences/` folder
and `BUNDLE-INFO.json`. The corresponding source of the GPL and LGPL code in the bundles is attached to
this release. No file in this release contains MediaTek's download agent or any device maker's
preloader image: the bundles and the attached mtkclient source leave mtkclient's `Loader/` folder out,
the download agent is fetched on first use as above, and the Y2 needs no preloader.
