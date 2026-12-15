# Flashing on Windows with SP Flash Tool

On macOS and Linux the installer engine talks to the player through mtkclient
([flashing-macos.md](flashing-macos.md)). On Windows it can go through **SP Flash Tool v5.1904**,
MediaTek's own flasher, instead. The engine writes the tool's instructions, starts it in console
mode and reads its output. The work on the system image is the same either way.

This route is new. One install and one restore have been run on a player, both through the desktop
app; see [../tested-hardware.md](../tested-hardware.md). The commands below use the same engine
but have not been run against a player on Windows.

## What is and is not written

Only the system partition (`ANDROID`) is written, with the tool's Download Only command. The
music storage, the settings, the boot loader and the preloader are not marked for writing, and the
engine has no way to ask the tool to format. "Format All + Download", which other guides use when
the tool reports error 8502, erases everything on the player. Do not use it.

## What you need

None of these three is part of Studio Pocket, and none is in this repository or its releases:

- **SP Flash Tool v5.1904 for Windows.** It is MediaTek's program. Unzip it into a folder whose path has plain
  English letters only; the tool cannot open other paths.
- **MediaTek's USB driver** (`DriverInstall.exe`). Windows 10 has no driver of its own for the
  player's set-up connection: without one, Device Manager shows "MT65xx Preloader" under **Other
  devices** for a few seconds after the pinhole is pressed. Restart the computer after installing it.
- **The Y2's preloader image**, which the tool reads the player's memory settings from. The engine
  downloads it on first use and checks it against a pinned hash
  (`packages/firmware-tools/src/preloader-pin.json`). It is never written to the player.

You also need e2fsprogs (`scripts/build-e2fsprogs-windows.sh`) and the rest of
[the README](../../README.md)'s list.

The desktop app downloads the tool and the driver installer itself. Where each file comes from and
whose it is: [../licensing/third-party.md](../licensing/third-party.md).

## Steps

```
set STUDIO_POCKET_SPFLASH_DIR=C:\SPFlashTool
studio-pocket-firmware spflash-check
studio-pocket-firmware read-device --firmware-dir <dir> --tool spflash
studio-pocket-firmware prepare-device --firmware-dir <dir> --apk <apk>
studio-pocket-firmware write --firmware-dir <dir> --action install
studio-pocket-firmware write --firmware-dir <dir> --action restore     (to go back)
```

The tool is started once for the read and twice for a write: a short check of the software on the
connected player, then the write. Every start waits for the player to be restarted with the reset
pinhole, cable connected.

- Press only once it says it is waiting. The tool first loads the whole system image, which takes
  a while on an old computer, and a press before that does nothing.
- The player can be seen for only a few seconds after each press. If nothing happens within about
  10 seconds, press again.
- Once writing has started, do not press the pinhole or unplug the player.

Keep the same player connected throughout. SP Flash Tool does not report which player it is
talking to, so a player is filed by its software (`units/sp-…`), and the write goes to whichever
player answers with that software on it.

## How the addresses and the partition table are handled

The tool compares the partition table file it is given (the "scatter") with the table on the player and refuses to
write when they differ (error 8502, "PMT changed for the ROM"). What a Y2 on stock 3.2.0 showed:

- **Addresses.** The tool's read-back addresses are the scatter's *linear* ones: the system
  partition is at `0x6580000`, not at its physical address `0x5180000`. The engine still measures
  where the partition is and accepts only those two places.
- **The music storage (`FAT`).** The scatter leaves its size open (`0x0`); the player's table holds
  the real one (`0x15dc00000`). After a refusal that names exactly this, the engine fills in
  the player's figure and starts the write once more, which takes one more press. It keeps the
  figure in the player's folder, so later writes from that computer start with it.
- **The reserved area at the end (`BMTPOOL`).** The scatter counts its address from the end of the
  storage, and the tool works out a length from it that no player's table holds. Together with
  `FAT`'s size it is given its real address, where `FAT` ends, and the tool then leaves it out of
  the comparison.

These are changes to a file on the computer. Any other difference is still refused, with the
partition and the figures in the error. The reasoning is in the comments of
`packages/firmware-tools/src/spflash.ts`.

## When it does not work

| What you see | What to do |
|---|---|
| The tool never finds the player | Look in Device Manager while you press the pinhole. "MT65xx Preloader" under Other devices: the driver is missing. Nothing at all: try another cable (some only charge) or another USB port |
| `S_DL_GET_DRAM_SETTING_FAIL (5054)` | The tool had no preloader image. Check that the computer was online for the first read, or name your own file with `STUDIO_POCKET_PRELOADER_FILE` |
| Error 8502 with a partition's name | Nothing was written. Report the whole line; it has the figures needed to fix it |
| "Access is denied" for the tool's folder | A `flash_tool.exe` from an earlier try is still running. Restart the computer |

The tool's own logs are in `C:\ProgramData\SP_FT_Logs`.
