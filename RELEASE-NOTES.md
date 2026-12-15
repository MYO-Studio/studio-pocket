# Studio Pocket 0.14.0

This release lets the installer engine set up and restore a player **on Windows**, through MediaTek's
SP Flash Tool. The player itself is unchanged. This is still a **pre-release**: a lot is untested
(below). Read
[`docs/tested-hardware.md`](https://github.com/MYO-Studio/studio-pocket/blob/v0.14.0/docs/tested-hardware.md) before you write to a player,
and keep the restore copy the installer makes.

## What's new

**Installer**

- **Windows, through SP Flash Tool v5.1904.** The engine writes the tool's instructions, runs it and
  judges the result. `studio-pocket-firmware spflash-check` says whether your copy of the tool can be
  used, and `read-device --tool spflash` reads a player through it; the write and the restore then go
  the same way. What you need and how it works:
  [`docs/development/flashing-windows.md`](https://github.com/MYO-Studio/studio-pocket/blob/v0.14.0/docs/development/flashing-windows.md).
- **Only the system partition is written**, as on macOS. The engine cannot ask the tool to format, so
  what is in the player's storage stays there.
- **Error 8502 ("PMT changed for the ROM")** is handled for the two differences a Y2 showed: the
  engine corrects its partition table file to match the player and starts the write once more. Any
  other difference is refused, with the partition and the figures in the message. Do not use "Format
  All + Download" to get past this error, as other guides suggest: it erases the player.
- macOS and Linux still use mtkclient.

**Player, library format, sync engine and transcoder**

- No changes since 0.13.0. The player is 0.14.0 (versionCode 19) and `studio-pocket-transcode` is
  0.14.0 so that their versions match the release.

## What was tested

On a Y2 with stock 3.2.0, from a Windows 10 PC, on 2026-12-15, with this engine in a test build of the
desktop app:

- **An install**, and then **a restore** of the player's original software. Both were reported
  successful, and the files in the player's own storage were still there afterwards.

Also:

- Every package's tests pass on the tagged commit, and the player's unit tests and lint pass in CI.

## What was not tested

- **The macOS route on a player since this change.** The install code is shared by both routes. Its
  tests pass, but no player has been read or written from a Mac with this version.
- **The 0.14.0 APK on a player.** Its code is 0.13.0's.
- On Windows: an upgrade, Windows 11, the `studio-pocket-firmware` commands (the runs went through the
  desktop app), mtkclient, and `studio-pocket-sync` to a drive letter.
- Everything listed as untested for 0.13.0 that has not been tried since: an exFAT card, a card from
  another player, a 3.2.8 player other than the test player, Linux for the installer, stock firmware
  3.2.1, and interrupting a write to the player.

## The files

| File | What it is |
|---|---|
| `StudioPocket-0.14.0.apk`, `player.json` | The player, signed with the release key, and its version, size and SHA-256 |
| `studio-pocket-firmware-tools-0.14.0.tgz`, `studio-pocket-library-format-0.14.0.tgz`, `studio-pocket-sync-engine-0.14.0.tgz` | The packages, as `pnpm pack` builds them |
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

([`release/signing-certificate.sha256`](https://github.com/MYO-Studio/studio-pocket/blob/v0.14.0/release/signing-certificate.sha256) in the repository). `scripts/check-apk-signer.sh
StudioPocket-0.14.0.apk` compares it for you; do not install an APK whose digest differs.

## The first install downloads a file

On macOS and Linux, the first time it reads or writes a player, `studio-pocket-firmware` downloads MediaTek's download
agent (`MTK_AllInOne_DA_mt6590.bin`, the program mtkclient loads into the player) from upstream
mtkclient at the commit the bundles are built from, checks it against the SHA-256 in
[`packages/firmware-tools/src/da-pin.json`](https://github.com/MYO-Studio/studio-pocket/blob/v0.14.0/packages/firmware-tools/src/da-pin.json) and keeps it in
the firmware dir. This project does not distribute it. Offline, point `STUDIO_POCKET_DA_FILE` at a copy
you fetched yourself; the [README](https://github.com/MYO-Studio/studio-pocket/blob/v0.14.0/README.md#the-first-flash-downloads-one-file) says how.

On Windows through SP Flash Tool it downloads the Y2's preloader image instead, from the community's
repository at a pinned commit, checks it against
[`packages/firmware-tools/src/preloader-pin.json`](https://github.com/MYO-Studio/studio-pocket/blob/v0.14.0/packages/firmware-tools/src/preloader-pin.json)
and uses it only to read the player's memory settings. It is never written to a player. SP Flash Tool
itself and MediaTek's USB driver are yours to supply when you use the commands; this project
distributes neither.

## Licences

Studio Pocket's own code is licensed under **GPL-3.0-only** (see `LICENSE`), or under a commercial
licence from the copyright holder (`COPYING.commercial`). The player APK and the tool bundles also
contain third-party components under their own licences: they are listed in
[`docs/licensing/third-party.md`](https://github.com/MYO-Studio/studio-pocket/blob/v0.14.0/docs/licensing/third-party.md), the APK carries the GPL-3.0 and their notices (shown on
the player under Settings > About > Licences), and each bundle carries them in its `licences/` folder
and `BUNDLE-INFO.json`. The corresponding source of the GPL and LGPL code in the bundles is attached to
this release. No file in this release contains MediaTek's download agent or any device maker's
preloader image: the bundles and the attached mtkclient source leave mtkclient's `Loader/` folder out,
and the download agent is fetched on first use as above. The Y2's preloader image is needed on Windows
only, where it is fetched on first use too.
