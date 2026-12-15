// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

import { parseSuperblock, SUPERBLOCK_PROBE_BYTES, type Ext4Superblock } from './ext4.js';
import { targetPartition, type FirmwareManifest } from './manifest.js';
import type { FirmwarePlatform } from './platform.js';

/**
 * Where the system partition really is on a unit, measured from the device itself.
 *
 * Why: the archive scatter is not necessarily the unit's layout (the tested Y2 has ANDROID
 * 0x880000 before the scatter's linear address), partition names are not available
 * (no PMT, no MBR mtkclient can parse), and mtkclient addresses are linear user-area
 * offsets. So the read reads a window that certainly contains the partition, finds the
 * system ext4 superblock in it, and only trusts the result for a write when the NEXT
 * partition's superblock (CACHE is ext4 on the Y2) sits exactly where the system filesystem
 * ends. Two independent markers, or no write.
 */
export const LAYOUT_FILE = 'device-layout.json';
export const DEFAULT_SCAN_ALIGN = 0x10000;
export const DEFAULT_MAX_SCAN = 64 * 1024 * 1024;

export interface ReadWindow {
    /** Linear address where the read starts. */
    start: number;
    length: number;
}

/**
 * The window a first read on an unknown unit covers: from `linearAddressOffset` before the
 * scatter's ANDROID (linear) address up to the scatter's CACHE (linear) address. For the
 * Y2 manifests that is 0x5180000 + 0x34800000: any layout where ANDROID moved up to
 * 0x1400000 earlier than the scatter says is captured together with its end marker.
 */
export function windowForManifest(manifest: FirmwareManifest): ReadWindow {
    const offset = Number.parseInt(manifest.linearAddressOffset, 16);
    const android = targetPartition(manifest);
    const cache = manifest.partitions.find((p) => p.name === 'CACHE');
    if (!cache) throw new Error('manifest has no CACHE partition to bound the read window');
    const androidLinear = Number.parseInt(android.physicalStart, 16) + offset;
    const cacheLinear = Number.parseInt(cache.physicalStart, 16) + offset;
    const start = androidLinear - offset;
    return { start, length: cacheLinear - start };
}

/**
 * The window a first read through SP Flash Tool covers, in that tool's addressing: from the
 * manifest's linear offset before the table's ANDROID start (the scatter's physical_start_addr)
 * to that offset and one MiB after the partition's end. If the tool's addresses are what its
 * scatter says, the filesystem starts exactly at the table's address. Nobody has measured that on
 * a Y2 yet, and the two other things it could be are both inside the window: mtkclient's
 * addresses for the same bytes are higher by the size of the boot regions (never more than the
 * offset), and the tested Y2's partition sits 0x880000 before the scatter's linear address, which
 * would put it that far before the table's address if the tool counts from the user area and the
 * player's table differs from the scatter. A read that finds the partition anywhere but at the
 * table's address or the scatter's linear address (where a real Y2's is) is reported with its
 * numbers and nothing is kept (spFlashLayoutProblems).
 */
export function spFlashWindowForManifest(manifest: FirmwareManifest): ReadWindow {
    const android = targetPartition(manifest);
    const offset = Number.parseInt(manifest.linearAddressOffset, 16);
    const tableStart = Number.parseInt(android.physicalStart, 16);
    const start = Math.max(0, tableStart - offset);
    return { start, length: tableStart - start + Number.parseInt(android.size, 16) + offset + 0x100000 };
}

/** Which tool's addresses a layout is in. Layouts written before SP Flash Tool support carry none: mtkclient's. */
export type AddressSpace = 'mtkclient-linear' | 'spflash-user';

export const addressSpaceOf = (layout: Pick<DeviceLayout, 'addressSpace'>): AddressSpace => layout.addressSpace ?? 'mtkclient-linear';

/**
 * Why a layout measured through SP Flash Tool cannot be written through it (empty when it can).
 * The tool writes ANDROID where the player's partition table says, so the read must have found
 * a filesystem that fills the partition, with the next partition right behind it, at one of the
 * two addresses the scatter gives that partition:
 *
 * - its linear_start_addr (the table's address plus the manifest's linearAddressOffset). This is
 *   what SP Flash Tool v5.1904 does on a real Y2 (measured 2026-12-14, stock 3.2.0: the system
 *   partition was read back at 0x6580000, the table says 0x5180000, the offset is 0x1400000):
 *   its read-back counts the way the scatter's linear column does.
 * - its physical_start_addr (shift 0), what the tool's source suggested before any player was read.
 *
 * A partition found anywhere else means the player's table is not the scatter's, or the tool
 * counts in a way nobody has seen; such a player is refused and its numbers reported. The
 * read-backs of a later write use the measured address, whichever of the two it was.
 */
export function spFlashLayoutProblems(layout: DeviceLayout, manifest: FirmwareManifest): string[] {
    const android = targetPartition(manifest);
    const start = Number.parseInt(android.physicalStart, 16);
    const size = Number.parseInt(android.size, 16);
    const linear = Number.parseInt(manifest.linearAddressOffset, 16);
    const toHex = (n: number) => `0x${n.toString(16)}`;
    const problems: string[] = [];
    if (addressSpaceOf(layout) !== 'spflash-user') problems.push('the layout was not measured through SP Flash Tool');
    const shift = layout.android.start - start;
    if (shift !== 0 && shift !== linear) problems.push(`the system partition was found at ${toHex(layout.android.start)}, ${toHex(Math.abs(shift))} ${shift > 0 ? 'after' : 'before'} the partition table’s address (${toHex(start)}); writing through SP Flash Tool is only supported where it is at the table’s address or its linear address (${toHex(start + linear)})`);
    if (layout.android.size !== size) problems.push(`the system filesystem is ${toHex(layout.android.size)} bytes, the partition is ${toHex(size)}`);
    if (!layout.endMarker) problems.push('the partition after the system partition was not found where it should start');
    return problems;
}

export interface SystemFsHit {
    /** Offset of the filesystem inside the scanned file. */
    offset: number;
    superblock: Ext4Superblock;
}

export interface ScanOptions {
    align?: number;
    maxScan?: number;
    /**
     * Only a filesystem of exactly this many bytes counts. Used when the window starts at the
     * table's own address (SP Flash Tool reads), where a smaller ext4 partition could come first.
     */
    fsBytes?: number;
}

/** First ext4 superblock at `align` boundaries within the first `maxScan` bytes of `file` (of `fsBytes` bytes, when given). */
export async function findSystemFs(p: FirmwarePlatform, file: string, options: ScanOptions = {}): Promise<SystemFsHit | null> {
    const align = options.align ?? DEFAULT_SCAN_ALIGN;
    const size = (await p.stat(file)).size;
    const limit = Math.min(size, options.maxScan ?? DEFAULT_MAX_SCAN);
    for (let offset = 0; offset + SUPERBLOCK_PROBE_BYTES <= limit; offset += align) {
        const superblock = parseSuperblock(await p.readBytes(file, offset, SUPERBLOCK_PROBE_BYTES));
        if (superblock && (options.fsBytes === undefined || superblock.fsBytes === options.fsBytes)) return { offset, superblock };
    }
    return null;
}

export interface DeviceLayout {
    measured: string;
    method: string;
    /**
     * Which tool's addresses `start`, `end` and `windowStart` are in. Absent in layouts measured
     * before SP Flash Tool support: mtkclient's. A layout is only ever used with the tool it was
     * measured through (the same bytes have different addresses in the other one).
     */
    addressSpace?: AddressSpace;
    /**
     * SP Flash Tool layouts only: how many bytes after (negative: before) the partition table's
     * address the system partition was found. Only a layout with 0 is ever kept or written
     * (spFlashLayoutProblems); any other value is reported and the read is dropped.
     */
    addressShift?: number;
    windowStart: number;
    android: {
        start: number;
        size: number;
        end: number;
        uuid: string;
        blocks: number;
        blockSize: number;
        mountCount: number;
    };
    /** The partition that starts exactly at android.end (CACHE on the Y2), when its superblock is there. */
    endMarker: { start: number; size: number; uuid: string } | null;
    trustedForWrite: boolean;
    /** The same numbers as hex strings, for humans reading the JSON. */
    hex: { androidStart: string; androidSize: string; androidEnd: string };
}

export class LayoutError extends Error {}

/**
 * Measures the system partition inside `windowFile` (a read that started at linear address
 * `windowStart`). Throws LayoutError when no ext4 superblock is found; `trustedForWrite` is
 * false when the end marker is missing (the read was too short, or the layout is not the one
 * this tool understands).
 */
export async function measureLayout(p: FirmwarePlatform, windowFile: string, windowStart: number, options: ScanOptions = {}): Promise<DeviceLayout> {
    const hit = await findSystemFs(p, windowFile, options);
    if (!hit) throw new LayoutError('no ext4 superblock found in the read window: this is not the layout the tool understands');
    const sb = hit.superblock;
    const start = windowStart + hit.offset;
    const size = sb.fsBytes;
    const end = start + size;
    const probe = await p.readBytes(windowFile, hit.offset + size, SUPERBLOCK_PROBE_BYTES);
    const next = probe.length >= SUPERBLOCK_PROBE_BYTES ? parseSuperblock(probe) : null;
    const endMarker = next ? { start: end, size: next.fsBytes, uuid: next.uuid } : null;
    const toHex = (n: number) => `0x${n.toString(16)}`;
    return {
        measured: new Date().toISOString(),
        method: 'read-only mtkclient read; addresses are mtkclient linear user-area offsets; end marker = next partition superblock',
        windowStart,
        android: { start, size, end, uuid: sb.uuid, blocks: sb.blocksCount, blockSize: sb.blockSize, mountCount: sb.mountCount },
        endMarker,
        trustedForWrite: endMarker !== null,
        hex: { androidStart: toHex(start), androidSize: toHex(size), androidEnd: toHex(end) },
    };
}

export async function writeLayout(p: FirmwarePlatform, dir: string, layout: DeviceLayout): Promise<string> {
    const file = p.join(dir, LAYOUT_FILE);
    await p.writeText(file, JSON.stringify(layout, null, 2) + '\n');
    return file;
}

export async function readLayout(p: FirmwarePlatform, dir: string): Promise<DeviceLayout | null> {
    const file = p.join(dir, LAYOUT_FILE);
    if (!(await p.stat(file)).exists) return null;
    try {
        const layout = JSON.parse(await p.readText(file)) as DeviceLayout;
        if (!layout.android || typeof layout.android.start !== 'number' || typeof layout.android.size !== 'number') return null;
        return layout;
    } catch {
        return null;
    }
}
