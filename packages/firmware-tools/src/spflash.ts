// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

import { debugfsQuery } from './e2fs.js';
import { identifyImage } from './ext4.js';
import type { FirmwareManifest } from './manifest.js';
import { targetPartition } from './manifest.js';
import type { MtkProgress } from './mtk.js';
import type { FirmwarePlatform } from './platform.js';

/**
 * SP Flash Tool as the second way to reach the player (Windows). Everything here is pure
 * except the content-anchor helpers at the end; nothing in this file starts a process.
 *
 * SP Flash Tool is MediaTek's own flasher. It is NOT part of Studio Pocket and is never
 * shipped with it: the person points the app at their own copy (v5.1904, the one the Innioasis
 * community uses for these players), and the runner starts `flash_tool.exe -r -i <plan>.xml`
 * in that folder. See docs/development/flashing-windows.md.
 *
 * How it differs from the mtkclient path (./mtk.ts), and why:
 *
 * - Addresses. The tool's read-back takes an address and a region (EMMC_USER). On a real Y2
 *   (measured 2026-12-14) that address counts the way the scatter's linear_start_addr does:
 *   the system partition answers at the table's address plus the manifest's linearAddressOffset
 *   (0x6580000 against 0x5180000). mtkclient's legacy addresses for the same bytes are 0xB80000
 *   above the table's. The read still measures it every time: it looks for the system partition
 *   on both sides of the table's address and records how far off it was (the "address shift").
 *   Only a player read at the scatter's linear or physical address is kept and written, and the
 *   write's read-backs use the measured address; any other is reported with its numbers. A layout
 *   always says which tool's addresses it is in and is never used with the other tool (./layout.ts).
 * - Writing. The tool writes by its scatter file, in Download Only mode, and first compares
 *   the scatter with the partition table on the player (it refuses when they differ). So the
 *   engine writes a scatter in which ANDROID is the only downloadable partition. Where the
 *   bytes go is the tool's decision, exactly as when the player's maker flashes it; the
 *   read-backs that verify the write follow in the same session.
 * - Identity. The tool does not print the eMMC id, so a player cannot be named by it. A
 *   player read through this tool is filed by what its software is (the content anchor below):
 *   the folder names a build, not a player, and every player with that factory software shares
 *   it. A short check session before every write reads that anchor back from the player. That is
 *   a check of software, in a session of its own; it does not tie the write to one player.
 * - Restart. A session that writes ends by arming the player's watchdog: the player restarts
 *   by itself about three seconds after the last read-back. A session that only reads leaves
 *   the player waiting (dark screen) until it is restarted by hand.
 */
export type FlashBackend = 'mtkclient' | 'spflash';

export const SP_FLASH_EXE = 'flash_tool.exe';
export const SP_FLASH_DA = 'MTK_AllInOne_DA.bin';
/**
 * The tool's schema file. `flash_tool.exe -i` checks its XML against this file in its own folder
 * and stops with "Invalid xml file" when it is missing, so a folder without it cannot be used.
 */
export const SP_FLASH_SCHEMA = 'console_mode.xsd';
/** Everything a usable SP Flash Tool folder must hold. */
export const SP_FLASH_REQUIRED = [SP_FLASH_EXE, SP_FLASH_DA, SP_FLASH_SCHEMA] as const;
export const SP_SCATTER_FILE = 'MT6582_Android_scatter.txt';
/** EMMC_PART_USER in the tool's EMMC_Part_E (BootRom/DOWNLOAD.H): the eMMC user area. */
export const EMMC_PART_USER = 8;
/** How long the tool searches for the player's USB port before it gives up (the value the tool's own sample and the community's updater use). */
export const SP_SEARCH_TIMEOUT_MS = 3_600_000;
/** Printed when the tool has loaded its files (agent, scatter, images) and goes on to look for the player (ConsoleMode/ConsoleModeEntry.cpp). */
export const SP_GENERAL_DONE_LINE = 'General command exec done!';
/** The tool's last line when every command ran without an exception. */
export const SP_COMPLETE_LINE = 'All command exec done!';
/** Printed when the download command finished: every image was sent and accepted (Cmd/DADownloadAll.cpp). */
export const SP_DOWNLOAD_OK_LINE = 'Download Succeeded.';
/** How long the tool may keep running after its completion line before the runner ends it. */
export const SP_COMPLETE_GRACE_MS = 15_000;
/** Read-backs are whole 4 KiB blocks: a multiple of the eMMC sector and of the ext4 block. */
export const SP_READ_UNIT = 0x1000;
/** The tool's exit codes for "stopped before it looked for a player": bad XML or arguments (-1), no storage type (-2), agent, scatter or image not loaded (-3). */
export const SP_STARTUP_EXIT_CODES = [-1, -2, -3] as const;

export class SpFlashError extends Error {}

const xmlEscape = (value: string) => value.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c] ?? c));

/** 0x + sixteen digits, the way the tool's own exporter writes addresses (it reads them back with %llX). */
export function spHex(n: number): string {
    if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`not a non-negative safe integer: ${n}`);
    return `0x${n.toString(16).toUpperCase().padStart(16, '0')}`;
}

/**
 * The tool reads its XML as UTF-8 and then converts every path to the computer's 8-bit code
 * page, so a path with a letter outside that page cannot be opened. Plain ASCII is the only
 * thing that works everywhere; anything else is refused here with a message a person can act on.
 * The paths are the tool's own folder and the app's data folder, which on Windows sits under
 * the account's name.
 */
export function assertToolPath(file: string, what: string): string {
    if (!file) throw new SpFlashError(`${what}: no path`);
    // eslint-disable-next-line no-control-regex
    if (/[^\x20-\x7e]/.test(file)) {
        throw new SpFlashError(`SP Flash Tool cannot open ${what}: its path has letters outside plain English (${file}). If that is the SP Flash Tool folder, move it (for example to C:\\SPFlashTool). If it is this app's own folder, the Windows account name is the cause: use an account whose name is plain letters.`);
    }
    if (/[<>"|?*]/.test(file)) throw new SpFlashError(`${what}: not a usable path (${file})`);
    return file;
}

export interface SpReadItem {
    /** Address for the tool's read-back in region EMMC_USER. */
    start: number;
    length: number;
    /** Absolute path the tool writes the bytes to; its folder must exist. */
    file: string;
}

export interface SpSession {
    /** The SoC as the tool names it (the manifest's platform.soc): MT6582. */
    chip: string;
    /** The download agent in the tool's own folder; the tool refuses any other. */
    daFile: string;
    /**
     * The scatter the tool loads before anything else (it tells the tool the chip and the
     * storage, as loading one does in its window). Absent: the session runs without one.
     */
    scatterFile?: string;
    /**
     * What the tool does about images once the scatter is loaded. 'auto' (the default): it
     * loads the image of every downloadable partition from the scatter's folder, by name.
     * 'none': it is handed a list with one switched-off entry, so it loads nothing; for
     * sessions that only read.
     */
    roms?: 'auto' | 'none';
    /**
     * Download Only by the scatter: the tool writes every partition the scatter marks
     * is_download, from the image of that name beside it. Only ever with a scatter from
     * androidOnlyScatter(). The read-backs run after the download, in the same session.
     */
    download?: boolean;
    reads: SpReadItem[];
    searchTimeoutMs?: number;
}

/**
 * The console-mode configuration for one session (`flash_tool.exe -r -i <file>`), written to
 * the tool's schema (console_mode.xsd, v5.1904): general settings, then the commands in the
 * order the schema fixes (download-only before readback). Only two commands are ever emitted:
 * download-only and readback. Nothing here can format, and the desktop's runner refuses a plan
 * that names anything else.
 *
 * The connection is the one the community's updater uses for these players: USB, the charger
 * forced on ("WithoutBattery"), an hour to find the player.
 */
export function spFlashXml(session: SpSession): string {
    if (!/^MT\d{4}[A-Z]?$/.test(session.chip)) throw new SpFlashError(`not a MediaTek chip name: ${session.chip}`);
    const roms = session.roms ?? 'auto';
    if (!session.download && !session.reads.length) throw new SpFlashError('a session needs a download or at least one read-back');
    if (session.download && (!session.scatterFile || roms !== 'auto')) throw new SpFlashError('a download needs a scatter file and its image');
    if (roms === 'none' && !session.scatterFile) throw new SpFlashError('an image list needs a scatter file');
    for (const item of session.reads) {
        if (!Number.isSafeInteger(item.start) || item.start < 0 || item.start % 512 !== 0) throw new SpFlashError(`read-back start is not a whole sector: ${item.start}`);
        if (!Number.isSafeInteger(item.length) || item.length <= 0 || item.length % 512 !== 0) throw new SpFlashError(`read-back length is not a whole number of sectors: ${item.length}`);
    }
    const timeout = session.searchTimeoutMs ?? SP_SEARCH_TIMEOUT_MS;
    const lines = [
        '<?xml version="1.0" encoding="UTF-8" ?>',
        '<flashtool-config version="2.0">',
        '    <general>',
        `        <chip-name>${xmlEscape(session.chip)}</chip-name>`,
        '        <storage-type>EMMC</storage-type>',
        `        <download-agent>${xmlEscape(assertToolPath(session.daFile, 'the download agent'))}</download-agent>`,
        `        <scatter>${session.scatterFile ? xmlEscape(assertToolPath(session.scatterFile, 'the scatter file')) : ''}</scatter>`,
        '        <authentication></authentication>',
        '        <certification></certification>',
        // An entry that is switched off is never opened; the list only has to be non-empty for the
        // tool to skip looking for images (Cmd/GeneralCommand.cpp, LoadRoms).
        roms === 'none' ? '        <rom-list><rom index="0" enable="false"></rom></rom-list>' : '        <rom-list></rom-list>',
        `        <connection type="BromUSB" high-speed="true" power="WithoutBattery" timeout-count="${Math.trunc(timeout)}" com-port="" />`,
        '    </general>',
        '    <commands>',
    ];
    // The form the tool itself writes when it saves a configuration (Setting/DLOnlySetting.cpp).
    if (session.download) lines.push('        <download-only>', '            <da-download-all />', '        </download-only>');
    if (session.reads.length) {
        lines.push('        <readback>', '            <physical-readback is-physical-readback="false" />', '            <readback-list>');
        session.reads.forEach((item, index) => {
            // readback-index is the position in the tool's list, so it must count from 0 without gaps.
            lines.push(`                <readback-rom-item readback-index="${index}" readback-enable="true" readback-flag="NUTL_READ_PAGE_ONLY" start-address="${spHex(item.start)}" readback-length="${spHex(item.length)}" addr-flag="NUTL_ADDR_LOGICAL" part-id="${EMMC_PART_USER}">${xmlEscape(assertToolPath(item.file, 'a read-back file'))}</readback-rom-item>`);
        });
        lines.push('            </readback-list>', '        </readback>');
    }
    lines.push('    </commands>', '</flashtool-config>', '');
    return lines.join('\n');
}

/** One line of the tool's own account of why it refused a write: a partition whose place or size on the player is not the scatter's. */
export interface PmtChange {
    name: string;
    /** On the player (its partition table), then in the scatter. Addresses count as linear_start_addr does. */
    playerStart: number;
    scatterStart: number;
    playerSize: number;
    scatterSize: number;
}

/** `PMT changed for <FAT>: addr<0x73780000>-->addr<0x73780000>, len<0x15dc00000>-->len<0x0>` (DLOnlyCommand::CheckPMTLayoutChange). */
const PMT_CHANGE = /PMT changed for <([A-Za-z0-9_]+)>: addr<0x([0-9a-f]+)>-->addr<0x([0-9a-f]+)>, len<0x([0-9a-f]+)>-->len<0x([0-9a-f]+)>/i;

/** The part of a line that names a refused partition and its figures (parsePmtChange), without what the tool prints around it; null for any other line. */
export function pmtChangeText(line: string): string | null {
    return PMT_CHANGE.exec(line)?.[0] ?? null;
}

/** The partition and figures of a refused partition table; null for any other line. */
export function parsePmtChange(line: string): PmtChange | null {
    const m = PMT_CHANGE.exec(line);
    if (!m) return null;
    const n = (hex: string) => Number.parseInt(hex, 16);
    return { name: m[1]!, playerStart: n(m[2]!), scatterStart: n(m[3]!), playerSize: n(m[4]!), scatterSize: n(m[5]!) };
}

/**
 * The scatter with one partition given the size the player's own table has for it, or null when
 * that is not a change this engine makes.
 *
 * Before a download the tool compares every partition's start and size in the scatter with the
 * player's table and refuses when any differ. The stock scatter gives FAT (the music storage,
 * the last partition) the size 0x0, "whatever is left", while a player's table holds its real
 * size, which depends on the storage chip (seen on a Y2, 2026-12-14: 0x15dc00000). So the one
 * change made is to write the player's own figure where the scatter says 0x0, for a partition
 * that is not downloaded, starts exactly where the scatter says, and lies in the user area. That
 * makes the scatter agree with the player about a partition nothing here writes. Any other
 * difference (an address, a size the scatter does state, a downloadable partition) is left as
 * the refusal it is.
 *
 * The reserved pool after it (BMTPOOL) is placed in the same step. The scatter gives it an
 * address counted from the end of the storage (0xffff00a8: 0xa8 blocks of 0x20000 from the end)
 * and the tool, v5.1904, then takes its length to be the end of the storage minus that literal
 * number, which no player's table holds. Seen on the same Y2 once FAT had its size (2026-12-15):
 * `PMT changed for <BMTPOOL>: addr<0xffff00a8>-->addr<0xffff00a8>, len<0x1500000>-->len<0xd288ff58>`,
 * where 0xffff00a8 + 0xd288ff58 is the end of the storage and FAT's end is 0x1500000 before it.
 * The tool leaves BMTPOOL out of its comparison when the low 16 bits of its address are zero
 * (Cmd/DLOnlyCommand.cpp), so the pool is given the address it really has: the end of the
 * partition before it. That is only done when the pool is the last partition, directly follows
 * the sized one, is not downloaded, its size is what its counted address says, and the address
 * it gets has those low bits zero; otherwise the pool is left as it is.
 */
export function withPlayerPartitionSize(scatter: string, change: PmtChange): string | null {
    if (change.playerStart !== change.scatterStart || change.scatterSize !== 0) return null;
    if (!Number.isSafeInteger(change.playerSize) || change.playerSize <= 0 || change.playerSize % 512 !== 0) return null;
    const mark = '- partition_index:';
    const blocks = scatter.split(mark);
    const field = (block: string, name: string) => new RegExp(`^  ${name}: (\\S+)$`, 'm').exec(block)?.[1];
    const at = blocks.findIndex((block, i) => i > 0 && field(block, 'partition_name') === change.name);
    if (at < 0 || blocks.filter((block, i) => i > 0 && field(block, 'partition_name') === change.name).length !== 1) return null;
    const block = blocks[at]!;
    if (field(block, 'is_download') !== 'false' || field(block, 'file_name') !== 'NONE' || field(block, 'region') !== 'EMMC_USER') return null;
    if (field(block, 'partition_size') !== '0x0' || Number.parseInt(field(block, 'linear_start_addr') ?? '', 16) !== change.scatterStart) return null;
    blocks[at] = block.replace(/^  partition_size: 0x0$/m, `  partition_size: 0x${change.playerSize.toString(16)}`);
    const pool = blocks[at + 1];
    if (pool !== undefined && at + 2 === blocks.length) {
        const hex = (name: string, of: string) => Number.parseInt(field(of, name) ?? '', 16);
        const counted = hex('linear_start_addr', pool);
        const blockSize = Number.parseInt(/^\s*block_size: (\S+)$/m.exec(blocks[0]!)?.[1] ?? '', 16);
        const linear = change.scatterStart + change.playerSize;
        const physical = hex('physical_start_addr', block) + change.playerSize;
        if (/BMTPOOL/.test(field(pool, 'partition_name') ?? '') && field(pool, 'is_download') === 'false' && field(pool, 'file_name') === 'NONE'
            && isTailAddress(counted) && hex('physical_start_addr', pool) === counted && hex('partition_size', pool) === (counted & 0xffff) * blockSize
            && Number.isSafeInteger(linear) && Number.isSafeInteger(physical) && linear % 0x10000 === 0 && physical % 0x10000 === 0) {
            blocks[at + 1] = pool
                .replace(/^  linear_start_addr: \S+$/m, `  linear_start_addr: 0x${linear.toString(16)}`)
                .replace(/^  physical_start_addr: \S+$/m, `  physical_start_addr: 0x${physical.toString(16)}`);
        }
    }
    return blocks.join(mark);
}

const SCATTER_RULE = '#'.repeat(108);
/** Partitions the stock scatter types as filesystem images; every other user-area partition is NORMAL_ROM. */
const FS_IMAGE_PARTITIONS = new Set(['ANDROID', 'CACHE', 'USRDATA']);
/** The scatter's "counted from the end of the user area" addresses (BMTPOOL): the same in both columns. */
const isTailAddress = (n: number): boolean => n >= 0xffff0000 && n <= 0xffffffff;

/** The partition table in the tool's file format (V1.1.1); `pick` says, per partition, which image file it names and whether it is downloadable. */
function scatterText(manifest: FirmwareManifest, pick: (name: string, stock: { file: string | null; download: boolean }) => { file: string | null; download: boolean }): string {
    const offset = Number.parseInt(manifest.linearAddressOffset, 16);
    const hex = (n: number) => `0x${n.toString(16)}`;
    const out = [
        SCATTER_RULE, '#', '#  General Setting ', '#    ', SCATTER_RULE,
        '- general: MTK_PLATFORM_CFG',
        '  info: ',
        '    - config_version: V1.1.1',
        `      platform: ${manifest.platform.soc}`,
        `      project: ${manifest.platform.mediatekProject}`,
        '      storage: EMMC',
        '      boot_channel: MSDC_0',
        '      block_size: 0x20000',
        SCATTER_RULE, '#', '#  Layout Setting', '#', SCATTER_RULE,
    ];
    manifest.partitions.forEach((part, at) => {
        const physical = Number.parseInt(part.physicalStart, 16);
        const region = part.region ?? 'EMMC_USER';
        const linear = region !== 'EMMC_USER' || isTailAddress(physical) ? physical : physical + offset;
        const chosen = pick(part.name, { file: part.file, download: part.download });
        out.push(
            `- partition_index: SYS${part.index}`,
            `  partition_name: ${part.name}`,
            `  file_name: ${chosen.file ?? 'NONE'}`,
            `  is_download: ${chosen.download ? 'true' : 'false'}`,
            `  type: ${part.op === 'BOOTLOADERS' ? 'SV5_BL_BIN' : FS_IMAGE_PARTITIONS.has(part.name) ? 'YAFFS_IMG' : 'NORMAL_ROM'}`,
            `  linear_start_addr: ${hex(linear)}`,
            `  physical_start_addr: ${part.physicalStart}`,
            `  partition_size: ${part.size}`,
            `  region: ${region}`,
            '  storage: HW_STORAGE_EMMC',
            '  boundary_check: true',
            '  is_reserved: false',
            `  operation_type: ${part.op}`,
            '  reserve: 0x00',
            ...(at === manifest.partitions.length - 1 ? [] : ['']),
        );
    });
    return out.join('\n') + '\n';
}

/**
 * The player's own scatter (its partition table in the tool's file format), rebuilt from the
 * manifest exactly as the factory package has it: the stock image names and the stock
 * is_download marks. For sessions that only read: it is written into a folder that holds
 * nothing else, so there is no image the tool could load. For the 3.2.1 manifest the output is
 * the stock file byte for byte (test/spflash.test.ts compares it with the fixture).
 */
export function stockScatter(manifest: FirmwareManifest): string {
    return scatterText(manifest, (_name, stock) => stock);
}

/**
 * The scatter a write uses: the player's own table with ONE change. ANDROID is the only
 * partition marked is_download, and its file is `imageFileName`; every other partition is
 * described the way the stock scatter describes the ones it never downloads (file NONE,
 * is_download false). Every address and size is the stock one, because the tool compares them
 * with the table on the player before it writes and refuses a difference. Marking partitions
 * not-downloadable in a copy of the scatter is how the community's updater keeps a player's
 * data; here every partition but one is left out the same way.
 */
export function androidOnlyScatter(manifest: FirmwareManifest, imageFileName: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(imageFileName)) throw new SpFlashError(`not a plain image file name: ${imageFileName}`);
    const target = targetPartition(manifest).name;
    if (manifest.partitions.filter((part) => part.name === target).length !== 1) throw new SpFlashError(`the partition table must name ${target} exactly once`);
    return scatterText(manifest, (name) => (name === target ? { file: imageFileName, download: true } : { file: null, download: false }));
}

/** The partition that holds the preloader, when the table names an image for it (stock: PRELOADER in EMMC_BOOT_1). */
export const PRELOADER_PARTITION = 'PRELOADER';

/** The file name the player's partition table gives its preloader image, or null when it names none. */
export function preloaderFileName(manifest: FirmwareManifest): string | null {
    const parts = manifest.partitions.filter((part) => part.name === PRELOADER_PARTITION);
    const file = parts.length === 1 ? parts[0]!.file : null;
    return file && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file) ? file : null;
}

/**
 * A scatter for sessions that only READ: the player's own table, in which the preloader is the
 * one partition that names an image (and, with `imageFileName`, ANDROID a second one). The tool
 * loads the named images from the scatter's folder before it connects, and takes the player's
 * memory settings out of the preloader; without them it stops with S_DL_GET_DRAM_SETTING_FAIL
 * (5054). It also prints the list it loaded ("rom list:Index(..)"), which the log keeps.
 *
 * Never for a session that downloads: this scatter marks the preloader is_download, and a
 * download would write it. The installer only ever pairs a download with androidOnlyScatter(),
 * and the desktop's runner reads the scatter of every download and refuses one that marks
 * anything but ANDROID.
 */
export function readScatter(manifest: FirmwareManifest, imageFileName?: string): string {
    const preloader = preloaderFileName(manifest);
    if (!preloader) throw new SpFlashError('the partition table names no preloader image');
    if (imageFileName !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(imageFileName)) throw new SpFlashError(`not a plain image file name: ${imageFileName}`);
    const target = targetPartition(manifest).name;
    return scatterText(manifest, (name) => (
        name === PRELOADER_PARTITION ? { file: preloader, download: true }
            : name === target && imageFileName !== undefined ? { file: imageFileName, download: true }
                : { file: null, download: false }
    ));
}

/**
 * Drops the tool's own decoration from a line, keeping the text. The tool prints
 * `<date> <time> FlashTool[pid][tid][D]: Class::Method(): text(file.cpp,21)`, and some lines
 * with spaces around the brackets (`Method (): text ( file.cpp , 21 )`).
 */
export function spFlashLineText(raw: string): string {
    let text = raw.trim();
    if (text.includes('FlashTool[')) {
        const at = text.indexOf(']: ');
        if (at >= 0) text = text.slice(at + 3).trim();
    }
    text = text.replace(/\(\s*[\w./\\:-]+\.(?:cpp|h)\s*,\s*\d+\s*\)$/, '').trim();
    text = text.replace(/^[A-Za-z_~][\w~]*(?:::[A-Za-z_~][\w~]*)*\s?\(\):\s+/, '').trim();
    return text;
}

/**
 * What the tool's status names mean for a person, for the ones seen on these players. The
 * tool's own text stays in the log; this is the sentence the installer shows.
 */
const SP_ERRORS: Array<[RegExp, string]> = [
    [/S_TIMEOUT|\b1042\b/, 'the player was not seen in time. Restart it with the cable connected while the tool is waiting. If Windows shows an unknown device instead of a COM port, the MediaTek USB driver is missing'],
    [/S_COM_PORT_OPEN_FAIL|\b1013\b/, 'the player’s port could not be opened. Close any other flashing tool and try again; if it keeps happening, the MediaTek USB driver is missing'],
    [/S_BROM_CMD_STARTCMD_FAIL|\b2005\b/, 'the player started before the tool could catch it. Restart it with the cable connected while the tool is waiting'],
    [/PMT changed|ERROR_ROM_MUST_ENABLE|\b8502\b/i, 'the partition table on this player is not the one this software expects, so SP Flash Tool refused to write. Nothing was written'],
    [/S_DL_GET_DRAM_SETTING_FAIL|\b5054\b/, 'SP Flash Tool could not set up the player’s memory, because it had no preloader file with settings for this player. Nothing was read or written'],
    [/S_CHIP_TYPE_NOT_MATCH/, 'the connected device is not the kind of player this was prepared for'],
    [/S_DA_INIT_SYNC_ERROR|S_DA_.*TIMEOUT/, 'the player stopped answering while the download agent was starting. Restart it with the cable connected and try again'],
    [/lib DA NOT match/i, 'the download agent is not the one that belongs to this copy of SP Flash Tool. Use the MTK_AllInOne_DA.bin from the same folder as flash_tool.exe'],
    [/Invalid xml file/i, 'SP Flash Tool did not accept the instructions it was given. Check that the folder is SP Flash Tool v5.1904 and still has its console_mode.xsd file'],
    [/Failed to find USB port/i, 'the player was not seen in time. Restart it with the cable connected while the tool is waiting. If Windows shows an unknown device instead of a COM port, the MediaTek USB driver is missing'],
    [/DL_LoadScatter failed|DL_AutoLoad failed|LoadRomFile failed|the rom path is invalid/i, 'SP Flash Tool could not load the files prepared for it. Nothing was sent to the player'],
];

export function explainSpFlashError(detail: string): string | null {
    for (const [pattern, meaning] of SP_ERRORS) if (pattern.test(detail)) return meaning;
    return null;
}

const SP_ERROR_LINE = /Connect BROM failed|Failed to Connect DA|Exception: err_code|Download failed|Readback failed|PMT changed|Get Storage type fail|Invalid parameter|Invalid xml file|the rom path is invalid|DL_LoadScatter failed|DL_AutoLoad failed|LoadRomFile failed|Failed to find USB port|lib DA NOT match|\bS_[A-Z0-9_]{4,}\s*\(\d+\)|^error:/i;

/**
 * Classifies one line of the tool's console output into the phases the mtkclient path uses
 * (./mtk.ts), so one progress display serves both. null for lines that carry nothing useful.
 * The strings are the tool's own (Conn/Connection.cpp, Conn/ConnMedia.cpp, Arg/Brom*Arg.cpp,
 * Cmd/*.cpp in its source). A read percentage is the tool's, for the item it is reading;
 * spReadProgress() turns it into one for the whole session.
 */
export function parseSpFlashLine(raw: string): MtkProgress | null {
    const line = spFlashLineText(raw);
    if (!line) return null;
    if (line.includes(SP_COMPLETE_LINE)) return { phase: 'done', percent: 100 };
    if (SP_ERROR_LINE.test(line)) return { phase: 'error', percent: null, detail: line };

    let m: RegExpMatchArray | null;
    if ((m = line.match(/(\d{1,3})%\s*of data readback to PC/i))) return { phase: 'read', percent: Math.min(100, Number(m[1])) };
    if ((m = line.match(/(\d{1,3})%\s*of image data has been sent/i))) return { phase: 'write', percent: Math.min(100, Number(m[1])) };
    if ((m = line.match(/(\d{1,3})%\s*of (?:DA|bootloader) has been sent/i))) return { phase: 'da', percent: Math.min(100, Number(m[1])) };
    if (/Readback inited/i.test(line)) return { phase: 'read', percent: 0 };
    if (/Readback Succeeded/i.test(line)) return { phase: 'read', percent: 100 };
    if (/Downloading images|executing DADownloadAll/i.test(line)) return { phase: 'write', percent: 0 };
    if (/Download Succeeded/i.test(line)) return { phase: 'write', percent: 100 };
    if (/DA Connected/i.test(line)) return { phase: 'da', percent: 100 };
    if (/Downloading & Connecting to DA/i.test(line)) return { phase: 'da', percent: null };
    if (/BROM connected|^USB port detected/i.test(line)) return { phase: 'handshake', percent: null };
    // "Search usb" is not one of these: the tool prints it a second time when it looks for the
    // agent's high-speed port, and 'waiting' is what tells a person to restart the player.
    if (/Connecting to BROM|Scanning USB port/i.test(line)) return { phase: 'waiting', percent: null };
    return null;
}

/**
 * One percentage for a session's read-backs. The tool reports each item on its own (and only at
 * every tenth percent), so a session with a small item and a large one would otherwise run to
 * 100 twice. Returns a function that takes a line and gives the overall percentage when the line
 * moves it, else null. `lengths` are the items' lengths in the session's order.
 */
export function spReadProgress(lengths: number[]): (raw: string) => number | null {
    const total = lengths.reduce((sum, n) => sum + n, 0);
    let item = -1;
    let last = -1;
    return (raw) => {
        if (!total) return null;
        const line = spFlashLineText(raw);
        let within: number;
        const m = line.match(/(\d{1,3})%\s*of data readback to PC/i);
        if (/Readback inited/i.test(line)) {
            item = Math.min(item + 1, lengths.length - 1);
            within = 0;
        } else if (m) {
            if (item < 0) item = 0;
            within = Math.min(100, Number(m[1]));
        } else if (/Readback Succeeded/i.test(line)) {
            item = lengths.length - 1;
            within = 100;
        } else {
            return null;
        }
        const before = lengths.slice(0, item).reduce((sum, n) => sum + n, 0);
        const percent = Math.floor(((before + (lengths[item]! * within) / 100) / total) * 100);
        // The tool's own counter is shared between items, so a late line of the previous item must not move the bar back.
        if (percent <= last) return null;
        last = percent;
        return percent;
    };
}

/**
 * What a runner saw the tool say, kept while the tool runs. The installer decides on these
 * rather than on the lines it collected itself: on the desktop the lines and the result travel
 * on different channels, and a late line must not change what a finished session means.
 */
export interface SpFlashEvidence {
    /** The tool printed its completion line: every command ran. */
    completed: boolean;
    /** The tool loaded its files and went on to look for the player. False: it stopped at start-up and no player was involved. */
    reachedDevice: boolean;
    /** The tool started its download command: from here on something may have been written. */
    wroteData: boolean;
    /** The tool said its download finished: every image was sent and accepted. */
    downloadSucceeded: boolean;
    /**
     * The tool said it stopped at a point that comes before any write (SP_BEFORE_WRITE_MARKS) and
     * no download line had been seen by then. With `wroteData` false this is the tool's own word
     * that nothing was written, which the mere absence of download lines is not: output can be lost.
     */
    stoppedBeforeWrite: boolean;
}

export const noSpFlashEvidence = (): SpFlashEvidence => ({ completed: false, reachedDevice: false, wroteData: false, downloadSucceeded: false, stoppedBeforeWrite: false });

/** A line with any of these means the tool loaded its files and went on to look for the player (ConsoleMode/ConsoleModeEntry.cpp, Conn/*.cpp). */
export const SP_REACHED_DEVICE_MARKS = [SP_GENERAL_DONE_LINE, 'Connection create done', 'Search usb', 'Scanning USB port', 'Connecting to BROM'] as const;
/** A line with any of these means the tool started its download command (Cmd/DADownloadAll.cpp, Arg/BromDownloadArg.cpp). */
export const SP_WROTE_DATA_MARKS = ['executing DADownloadAll', 'Downloading images', 'Downloading bootloader', 'of image data has been sent', 'Download Succeeded'] as const;

/**
 * A line with any of these means the session ended before a download could begin: no player was
 * found, the agent did not start (Conn/Connection.cpp, Conn/ConnMedia.cpp), or the download
 * command compared the scatter with the player's partition table and refused (Cmd/DLOnlyCommand.cpp).
 */
export const SP_BEFORE_WRITE_MARKS = ['Connect BROM failed', 'Failed to Connect DA', 'Failed to find USB port', 'PMT changed'] as const;

/**
 * Folds one output line into the evidence. The desktop's runner does the same in Rust
 * (src-tauri/src/spflash.rs) with its own copy of these strings; its parity test fails when the
 * two lists differ.
 */
export function noteSpFlashLine(evidence: SpFlashEvidence, raw: string): void {
    if (raw.includes(SP_COMPLETE_LINE)) evidence.completed = true;
    if (SP_REACHED_DEVICE_MARKS.some((mark) => raw.includes(mark))) evidence.reachedDevice = true;
    if (SP_WROTE_DATA_MARKS.some((mark) => raw.includes(mark))) evidence.wroteData = true;
    if (!evidence.wroteData && SP_BEFORE_WRITE_MARKS.some((mark) => raw.includes(mark))) evidence.stoppedBeforeWrite = true;
    if (raw.includes(SP_DOWNLOAD_OK_LINE)) evidence.downloadSucceeded = true;
}

/** The last error the tool printed, in plain words when it is one this module knows; else its last lines. */
export function lastSpFlashError(lines: string[]): string {
    // A refused partition table: which partition and which figures is what a report needs, and
    // the tool says it on another line than its error. The latest one is added when it is not already there.
    let refusal: string | null = null;
    for (let i = lines.length - 1; i >= 0 && !refusal; i--) refusal = pmtChangeText(lines[i]!);
    const withRefusal = (text: string) => (refusal && !text.includes(refusal) ? `${text} [${refusal}]` : text);
    for (let i = lines.length - 1; i >= 0; i--) {
        const parsed = parseSpFlashLine(lines[i]!);
        if (parsed?.phase === 'error' && parsed.detail) {
            const meaning = explainSpFlashError(parsed.detail);
            return withRefusal(meaning ? `${meaning} (${parsed.detail})` : parsed.detail);
        }
    }
    return withRefusal(lines.slice(-3).map(spFlashLineText).filter(Boolean).join(' | ') || 'no output');
}

// ---------------------------------------------------------------------------------------------
// The content anchor: how a player is recognised without its eMMC id
// ---------------------------------------------------------------------------------------------

/** Players read through SP Flash Tool are filed under units/sp-<32 hex>/ (./units.ts): one folder per factory software, not per player. */
export const CONTENT_UNIT = /^sp-[0-9a-f]{32}$/;
export const isContentUnit = (id: string): boolean => CONTENT_UNIT.test(id);

/** The file whose bytes and place name the software on a player. */
export const ANCHOR_PATH = '/build.prop';

/**
 * Where the first block of /build.prop sits in the system filesystem, and what it holds.
 *
 * Why this file: it names the build (number, date, fingerprint), it never changes while the
 * player runs (the superblock and the journal do, on every start), and replacing the launcher
 * with debugfs does not move it. So the same block holds the same bytes on a player whether it
 * runs its original software, Studio Pocket, or a half-finished write of either, and holds
 * something else on a player with another build. It cannot tell two players with the same
 * factory software apart, and their system images need not be identical beyond this block: the
 * installer keeps every distinct original it reads (installer.ts, keepEarlierOriginal).
 */
export interface ContentAnchor {
    path: string;
    /** The filesystem block that holds the start of the file. */
    block: number;
    blockSize: number;
    /** How many bytes of that block belong to the file (the whole block for a longer file). */
    length: number;
    /** SHA-256 of those bytes. */
    sha256: string;
}

/** Size and first block from `debugfs stat <file>` (extent-mapped or block-mapped files). */
export function parseStatFirstBlock(statOutput: string): { size: number; block: number } | null {
    const size = statOutput.match(/\bSize:\s+(\d+)/);
    const block = statOutput.match(/(?:EXTENTS|BLOCKS):\s*\r?\n\s*\(0(?:-\d+)?\):\s*(\d+)/);
    if (!size || !block) return null;
    const parsed = { size: Number(size[1]), block: Number(block[1]) };
    return Number.isSafeInteger(parsed.size) && parsed.size > 0 && Number.isSafeInteger(parsed.block) && parsed.block > 0 ? parsed : null;
}

/** Finds the anchor in a raw system image on disk. Throws SpFlashError when the image has no usable /build.prop. */
export async function locateAnchor(p: FirmwarePlatform, image: string): Promise<ContentAnchor> {
    const kind = await identifyImage(p, image);
    if (kind.kind !== 'ext4') throw new SpFlashError(`${p.basename(image)} is not a raw ext4 image`);
    const blockSize = kind.superblock.blockSize;
    const stat = parseStatFirstBlock(await debugfsQuery(p, image, `stat ${ANCHOR_PATH}`));
    if (!stat) throw new SpFlashError(`could not find ${ANCHOR_PATH} in ${p.basename(image)}`);
    const length = Math.min(stat.size, blockSize);
    const bytes = await p.readBytes(image, stat.block * blockSize, length);
    if (bytes.length !== length) throw new SpFlashError(`${ANCHOR_PATH} lies outside ${p.basename(image)}`);
    return { path: ANCHOR_PATH, block: stat.block, blockSize, length, sha256: await p.sha256Bytes(bytes) };
}

/** Whether `file` (that block, read from somewhere else) starts with the anchor's bytes. */
export async function anchorMatches(p: FirmwarePlatform, anchor: ContentAnchor, file: string): Promise<boolean> {
    const info = await p.stat(file);
    if (!info.exists || info.size < anchor.length) return false;
    return (await p.sha256Bytes(await p.readBytes(file, 0, anchor.length))) === anchor.sha256;
}

export const sameAnchor = (a: ContentAnchor, b: ContentAnchor): boolean =>
    a.path === b.path && a.block === b.block && a.blockSize === b.blockSize && a.length === b.length && a.sha256 === b.sha256;

/**
 * The folder name for a player read through SP Flash Tool: `sp-` and 32 hex digits made from
 * the anchor and the size of the filesystem. The same software in the same place gives the same
 * name on every read, whatever the player runs at that moment.
 */
export async function contentUnitId(p: FirmwarePlatform, anchor: ContentAnchor, fsBlocks: number): Promise<string> {
    const text = `studio-pocket content unit 1\n${anchor.path}\n${anchor.block}\n${anchor.blockSize}\n${anchor.length}\n${fsBlocks}\n${anchor.sha256}\n`;
    return `sp-${(await p.sha256Bytes(new TextEncoder().encode(text))).slice(0, 32)}`;
}
