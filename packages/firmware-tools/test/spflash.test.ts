// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { spFlashLayoutProblems, spFlashWindowForManifest, type DeviceLayout } from '../src/layout.js';
import { parseManifest } from '../src/manifest.js';
import { findTool, nodePlatform } from '../src/node.js';
import {
    androidOnlyScatter, assertToolPath, contentUnitId, parsePmtChange, preloaderFileName, readScatter, withPlayerPartitionSize, explainSpFlashError, isContentUnit, lastSpFlashError, noSpFlashEvidence, noteSpFlashLine,
    parseSpFlashLine, parseStatFirstBlock, SP_COMPLETE_LINE, SP_DOWNLOAD_OK_LINE, SP_GENERAL_DONE_LINE, SpFlashError, spFlashLineText, spFlashXml,
    spHex, spReadProgress, stockScatter, type SpSession,
} from '../src/spflash.js';

const manifest = parseManifest(await readFile(new URL('../src/manifests/y2-stock-3.2.1.json', import.meta.url), 'utf8'));
const stockFixture = await readFile(new URL('./fixtures/y2-3.2.1-layout.scatter.txt', import.meta.url), 'utf8');

/** A line the way the tool prints it. */
const toolLine = (text: string, func = 'ConsoleMode::ConsoleModeEntry::Run') => `12/05/2026 10:00:00.000 FlashTool[1234][5678][D]: ${func}(): ${text}(ConsoleModeEntry.cpp,182)`;

const read: SpSession = { chip: 'MT6582', daFile: 'C:\\SPFlash\\MTK_AllInOne_DA.bin', reads: [{ start: 0x5180000, length: 0x1000, file: 'C:\\data\\window.img' }] };

describe('the console-mode configuration', () => {
    it('writes a read-only session with no scatter and no image list', () => {
        const xml = spFlashXml(read);
        expect(xml).toContain('<chip-name>MT6582</chip-name>');
        expect(xml).toContain('<storage-type>EMMC</storage-type>');
        expect(xml).toContain('<scatter></scatter>');
        expect(xml).toContain('<rom-list></rom-list>');
        expect(xml).not.toContain('download-only');
        expect(xml).toContain('readback-index="0" readback-enable="true" readback-flag="NUTL_READ_PAGE_ONLY" start-address="0x0000000005180000" readback-length="0x0000000000001000" addr-flag="NUTL_ADDR_LOGICAL" part-id="8">C:\\data\\window.img<');
    });

    it('uses the connection the community’s updater uses: charger on, an hour to find the player', () => {
        expect(spFlashXml(read)).toContain('<connection type="BromUSB" high-speed="true" power="WithoutBattery" timeout-count="3600000" com-port="" />');
    });

    it('hands the tool an image list that loads nothing when asked to', () => {
        const xml = spFlashXml({ ...read, scatterFile: 'C:\\data\\table\\MT6582_Android_scatter.txt', roms: 'none' });
        expect(xml).toContain('<scatter>C:\\data\\table\\MT6582_Android_scatter.txt</scatter>');
        expect(xml).toContain('<rom-list><rom index="0" enable="false"></rom></rom-list>');
    });

    it('puts the download before the read-backs and numbers the read-backs from 0', () => {
        const xml = spFlashXml({ ...read, scatterFile: 'C:\\out\\MT6582_Android_scatter.txt', download: true, reads: [...read.reads, { start: 0x200, length: 0x200, file: 'C:\\data\\b.bin' }] });
        expect(xml.indexOf('<download-only>')).toBeGreaterThan(0);
        expect(xml.indexOf('<download-only>')).toBeLessThan(xml.indexOf('<readback>'));
        expect(xml).toContain('<da-download-all />');
        expect([...xml.matchAll(/readback-index="(\d+)"/g)].map((m) => m[1])).toEqual(['0', '1']);
    });

    it('never names a command that formats or writes anything but the download', () => {
        const xml = spFlashXml({ ...read, scatterFile: 'C:\\out\\s.txt', download: true });
        const commands = xml.slice(xml.indexOf('<commands>') + '<commands>'.length, xml.indexOf('</commands>'));
        expect([...commands.matchAll(/<([a-z-]+)[ >/]/g)].map((m) => m[1]).filter((name, i, all) => all.indexOf(name) === i).sort())
            .toEqual(['da-download-all', 'download-only', 'physical-readback', 'readback', 'readback-list', 'readback-rom-item']);
    });

    it('refuses sessions that make no sense', () => {
        expect(() => spFlashXml({ ...read, reads: [] })).toThrow(/needs a download or at least one read-back/);
        expect(() => spFlashXml({ ...read, download: true })).toThrow(/needs a scatter file/);
        expect(() => spFlashXml({ ...read, scatterFile: 'C:\\s.txt', roms: 'none', download: true })).toThrow(/needs a scatter file and its image/);
        expect(() => spFlashXml({ ...read, roms: 'none' })).toThrow(/image list needs a scatter/);
        expect(() => spFlashXml({ ...read, chip: 'MT65' })).toThrow(/not a MediaTek chip name/);
        expect(() => spFlashXml({ ...read, reads: [{ start: 3, length: 0x200, file: 'C:\\a.bin' }] })).toThrow(/whole sector/);
        expect(() => spFlashXml({ ...read, reads: [{ start: 0, length: 100, file: 'C:\\a.bin' }] })).toThrow(/whole number of sectors/);
    });

    it('refuses paths the tool cannot open, with a sentence a person can act on', () => {
        expect(() => spFlashXml({ ...read, daFile: 'C:\\Users\\Zoë\\tool\\MTK_AllInOne_DA.bin' })).toThrow(SpFlashError);
        expect(() => assertToolPath('C:\\Users\\Zoë\\AppData\\window.img', 'a read-back file')).toThrow(/plain English.*account/s);
        expect(assertToolPath('C:\\Program Files (x86)\\SP Flash Tool\\a.bin', 'x')).toContain('Program Files');
        expect(() => assertToolPath('C:\\a?b', 'x')).toThrow(/not a usable path/);
    });

    it('escapes what XML needs escaped', () => {
        expect(spFlashXml({ ...read, daFile: "C:\\R&D's\\MTK_AllInOne_DA.bin" })).toContain('<download-agent>C:\\R&amp;D&apos;s\\MTK_AllInOne_DA.bin</download-agent>');
    });

    it('writes addresses as the tool does', () => {
        expect(spHex(0)).toBe('0x0000000000000000');
        expect(spHex(0x38580000)).toBe('0x0000000038580000');
        expect(() => spHex(-1)).toThrow(RangeError);
    });

    // The schema is MediaTek's file and is not in this repository. Point STUDIO_POCKET_SPFLASH_XSD at the
    // console_mode.xsd of an SP Flash Tool v5.1904 folder to check the generated files against it.
    const xsd = process.env.STUDIO_POCKET_SPFLASH_XSD;
    it.skipIf(!xsd)('is valid against the tool’s own schema', async () => {
        const xmllint = await findTool('xmllint');
        expect(xmllint, 'xmllint is needed for this check').toBeTruthy();
        const dir = await mkdtemp(path.join(os.tmpdir(), 'sp-xsd-'));
        try {
            const sessions: SpSession[] = [
                read,
                { ...read, scatterFile: 'C:\\t\\s.txt', roms: 'none' },
                { ...read, scatterFile: 'C:\\t\\s.txt' },
                { ...read, scatterFile: 'C:\\t\\s.txt', download: true, reads: [...read.reads, { start: 0, length: 0x100000, file: 'C:\\t\\b.bin' }] },
                { ...read, scatterFile: 'C:\\t\\s.txt', download: true, reads: [] },
            ];
            for (const [i, session] of sessions.entries()) {
                const file = path.join(dir, `${i}.xml`);
                await writeFile(file, spFlashXml(session));
                await promisify(execFile)(xmllint!, ['--noout', '--schema', xsd!, file]);
            }
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});

describe('the scatter files', () => {
    it('rebuilds the stock scatter from the manifest byte for byte', () => {
        expect(stockScatter(manifest)).toBe(stockFixture.replace(/\s*$/, '\n'));
    });

    it('marks ANDROID, and only ANDROID, downloadable in the scatter a write uses', () => {
        const text = androidOnlyScatter(manifest, 'system.studiopocket.img');
        const blocks = text.split('- partition_index:').slice(1);
        const downloadable = blocks.filter((b) => /is_download: true/.test(b));
        expect(downloadable).toHaveLength(1);
        expect(downloadable[0]).toContain('partition_name: ANDROID');
        expect(downloadable[0]).toContain('file_name: system.studiopocket.img');
        for (const block of blocks.filter((b) => !/partition_name: ANDROID\n/.test(b))) expect(block).toContain('file_name: NONE');
    });

    it('changes nothing else: every address, size, region and type is the stock one', () => {
        const strip = (text: string) => text.split('\n').filter((line) => !/^\s*(file_name|is_download):/.test(line)).join('\n');
        expect(strip(androidOnlyScatter(manifest, 'system.img'))).toBe(strip(stockScatter(manifest)));
    });

    it('refuses an image name that is not a plain file name', () => {
        expect(() => androidOnlyScatter(manifest, '..\\system.img')).toThrow(SpFlashError);
        expect(() => androidOnlyScatter(manifest, 'system image.img')).toThrow(SpFlashError);
    });
});

describe('the scatter for sessions that only read', () => {
    const names = (text: string) => text.split('- partition_index:').slice(1).filter((b) => /is_download: true/.test(b)).map((b) => `${b.match(/partition_name: (\S+)/)![1]}=${b.match(/file_name: (\S+)/)![1]}`);

    it('names the preloader image, which the tool takes the player’s memory settings from, and nothing else', () => {
        expect(preloaderFileName(manifest)).toBe('preloader_eastaeon82_wet_kk.bin');
        expect(names(readScatter(manifest))).toEqual(['PRELOADER=preloader_eastaeon82_wet_kk.bin']);
    });

    it('names the system image as well for the check before a write', () => {
        expect(names(readScatter(manifest, 'system.studiopocket.img'))).toEqual(['PRELOADER=preloader_eastaeon82_wet_kk.bin', 'ANDROID=system.studiopocket.img']);
        expect(() => readScatter(manifest, '..\\system.img')).toThrow(SpFlashError);
    });

    it('changes no address, size, region or type, and is never what a write uses', () => {
        const strip = (text: string) => text.split('\n').filter((line) => !/^\s*(file_name|is_download):/.test(line)).join('\n');
        expect(strip(readScatter(manifest, 'system.img'))).toBe(strip(stockScatter(manifest)));
        expect(names(androidOnlyScatter(manifest, 'system.img'))).toEqual(['ANDROID=system.img']);
    });

    it('is refused for a table that names no preloader image', () => {
        const without = { ...manifest, partitions: manifest.partitions.map((part) => (part.name === 'PRELOADER' ? { ...part, file: null } : part)) };
        expect(preloaderFileName(without)).toBeNull();
        expect(() => readScatter(without)).toThrow(/names no preloader image/);
    });
});

describe('a player whose table gives a size the scatter leaves open', () => {
    // The tool's own line from a Y2 on 2026-12-14.
    const LINE = '12/14/2026 21:30:40.123 FlashTool[1][2][D]: APCore::DLOnlyCommand::CheckPMTLayoutChange(): PMT changed for <FAT>: addr<0x73780000>-->addr<0x73780000>, len<0x15dc00000>-->len<0x0>(..\\..\\flashtool\\Cmd\\DLOnlyCommand.cpp,109)';
    const scatter = androidOnlyScatter(manifest, 'system.img');
    const change = parsePmtChange(LINE)!;

    it('reads the tool’s line', () => {
        expect(change).toEqual({ name: 'FAT', playerStart: 0x73780000, scatterStart: 0x73780000, playerSize: 0x15dc00000, scatterSize: 0 });
        expect(parsePmtChange('Exception: err_code[8502], err_msg[PMT changed for the ROM; it must be downloaded.]')).toBeNull();
    });

    it('gives that one partition the player’s size and changes nothing else', () => {
        const fixed = withPlayerPartitionSize(scatter, change)!;
        expect(fixed.replace('partition_size: 0x15dc00000', 'partition_size: 0x0').replace('linear_start_addr: 0x1d1380000', 'linear_start_addr: 0xffff00a8').replace('physical_start_addr: 0x1cff80000', 'physical_start_addr: 0xffff00a8')).toBe(scatter);
        expect(fixed.match(/is_download: true/g)).toHaveLength(1);
    });

    it('places the reserved pool after it where it really is, which the tool then leaves out of its comparison', () => {
        // The tool's line from the same Y2 on 2026-12-15, once FAT had its size: its own length for a pool at a counted address.
        const pool = parsePmtChange('PMT changed for <BMTPOOL>: addr<0xffff00a8>-->addr<0xffff00a8>, len<0x1500000>-->len<0xd288ff58>')!;
        const end = pool.scatterStart + pool.scatterSize;
        expect(end - pool.playerSize).toBe(change.playerStart + change.playerSize);
        const fixed = withPlayerPartitionSize(scatter, change)!;
        expect(fixed).toMatch(/partition_name: BMTPOOL\n(?: {2}.*\n)*? {2}linear_start_addr: 0x1d1380000\n {2}physical_start_addr: 0x1cff80000\n {2}partition_size: 0x1500000\n/);
        expect(0x1d1380000 % 0x10000).toBe(0);
        // A size that would not put the pool on such an address: FAT is sized, the pool stays.
        const odd = withPlayerPartitionSize(scatter, { ...change, playerSize: 0x15dc00200 })!;
        expect(odd).toMatch(/partition_size: 0x15dc00200\n/);
        expect(odd).toMatch(/linear_start_addr: 0xffff00a8\n {2}physical_start_addr: 0xffff00a8\n/);
    });

    it('refuses every other difference', () => {
        expect(withPlayerPartitionSize(scatter, { ...change, playerStart: 0x73700000 })).toBeNull();          // it starts elsewhere on the player
        expect(withPlayerPartitionSize(scatter, { ...change, scatterStart: 0x1, playerStart: 0x1 })).toBeNull(); // not the scatter's address
        expect(withPlayerPartitionSize(scatter, { ...change, playerSize: 0x15dc00001 })).toBeNull();
        expect(withPlayerPartitionSize(scatter, { ...change, playerSize: 0 })).toBeNull();
        expect(withPlayerPartitionSize(scatter, { ...change, name: 'NOPE' })).toBeNull();
        // A partition whose size the scatter states, and the one that is written.
        expect(withPlayerPartitionSize(scatter, { name: 'CACHE', playerStart: 0x39980000, scatterStart: 0x39980000, playerSize: 0x8000000, scatterSize: 0x7e00000 })).toBeNull();
        expect(withPlayerPartitionSize(scatter, { name: 'CACHE', playerStart: 0x39980000, scatterStart: 0x39980000, playerSize: 0x8000000, scatterSize: 0 })).toBeNull();
        expect(withPlayerPartitionSize(scatter, { name: 'ANDROID', playerStart: 0x6580000, scatterStart: 0x6580000, playerSize: 0x33400000, scatterSize: 0 })).toBeNull();
    });
});

describe('the tool’s output', () => {
    it('drops the tool’s decoration, tight or spaced', () => {
        expect(spFlashLineText(toolLine(SP_COMPLETE_LINE))).toBe(SP_COMPLETE_LINE);
        expect(spFlashLineText('12/05/2026 10:00:00.000 FlashTool[1][2][I]: Connection::ConnectBROM (): BROM connected ( Connection.cpp , 111 )')).toBe('BROM connected');
        expect(spFlashLineText('  plain text  ')).toBe('plain text');
        expect(spFlashLineText(toolLine('50% of image data has been sent (1 of 2)'))).toBe('50% of image data has been sent (1 of 2)');
    });

    it('classifies the lines a session prints, in the phases the mtkclient path uses', () => {
        expect(parseSpFlashLine(toolLine('Scanning USB port...'))).toEqual({ phase: 'waiting', percent: null });
        expect(parseSpFlashLine(toolLine('Connecting to BROM...'))).toEqual({ phase: 'waiting', percent: null });
        expect(parseSpFlashLine(toolLine('USB port detected: \\\\?\\usb#vid_0e8d'))).toEqual({ phase: 'handshake', percent: null });
        expect(parseSpFlashLine(toolLine('BROM connected'))).toEqual({ phase: 'handshake', percent: null });
        // Printed again while the agent's high-speed port is looked for: must not read as "restart the player".
        expect(parseSpFlashLine(toolLine('Search usb, timeout set as 3600000 ms'))).toBeNull();
        expect(parseSpFlashLine(toolLine('DA high speed USB port detected: x'))).toBeNull();
        expect(parseSpFlashLine(toolLine('USB port is obtained. path name(x), port name(y)'))).toBeNull();
        expect(parseSpFlashLine(toolLine('Downloading & Connecting to DA...'))).toEqual({ phase: 'da', percent: null });
        expect(parseSpFlashLine(toolLine('DA Connected'))).toEqual({ phase: 'da', percent: 100 });
        expect(parseSpFlashLine(toolLine('30% of data readback to PC (3 of 10)'))).toEqual({ phase: 'read', percent: 30 });
        expect(parseSpFlashLine(toolLine('executing DADownloadAll...'))).toEqual({ phase: 'write', percent: 0 });
        expect(parseSpFlashLine(toolLine('70% of image data has been sent (7 of 10)'))).toEqual({ phase: 'write', percent: 70 });
        expect(parseSpFlashLine(toolLine(SP_DOWNLOAD_OK_LINE))).toEqual({ phase: 'write', percent: 100 });
        expect(parseSpFlashLine(toolLine(SP_COMPLETE_LINE))).toEqual({ phase: 'done', percent: 100 });
        expect(parseSpFlashLine(toolLine('General Command exec'))).toBeNull();
        expect(parseSpFlashLine('')).toBeNull();
    });

    it('recognises the tool’s errors and says what they mean', () => {
        const line = toolLine('Connect BROM failed: S_TIMEOUT(1042)', 'Connection::ConnectBROM');
        expect(parseSpFlashLine(line)).toEqual({ phase: 'error', percent: null, detail: 'Connect BROM failed: S_TIMEOUT(1042)' });
        expect(explainSpFlashError('S_COM_PORT_OPEN_FAIL (1013)')).toMatch(/port could not be opened/);
        expect(explainSpFlashError('PMT changed for the ROM; it must be downloaded.')).toMatch(/partition table.*Nothing was written/);
        expect(explainSpFlashError('Invalid xml file')).toMatch(/console_mode\.xsd/);
        expect(explainSpFlashError('Exception: err_code[5054], err_msg[ERROR : S_DL_GET_DRAM_SETTING_FAIL (5054)]')).toMatch(/could not set up the player’s memory.*Nothing was read or written/);
        expect(explainSpFlashError('something else')).toBeNull();
        expect(lastSpFlashError([toolLine('Scanning USB port...'), line, toolLine('bye')])).toMatch(/not seen in time.*S_TIMEOUT\(1042\)/);
        expect(lastSpFlashError([toolLine('Scanning USB port...')])).toBe('Scanning USB port...');
        expect(lastSpFlashError([])).toBe('no output');
    });

    it('turns per-item read percentages into one for the whole session', () => {
        const overall = spReadProgress([0x1000, 0x1000, 0x6000]);
        const seen: number[] = [];
        const feed = (text: string) => { const p = overall(toolLine(text)); if (p !== null) seen.push(p); };
        feed('Readback inited...');
        for (const pct of [50, 100]) feed(`${pct}% of data readback to PC`);
        feed('Readback inited...');
        feed('100% of data readback to PC');
        feed('Readback inited...');
        for (const pct of [10, 50, 100]) feed(`${pct}% of data readback to PC`);
        feed('Readback Succeeded.');
        expect(seen).toEqual([0, 6, 12, 25, 32, 62, 100]);
        expect(seen).toEqual([...seen].sort((a, b) => a - b));
        expect(overall(toolLine('BROM connected'))).toBeNull();
    });

    it('never moves the overall percentage backwards, whatever the tool prints', () => {
        const overall = spReadProgress([0x1000, 0x1000]);
        expect(overall(toolLine('70% of data readback to PC'))).toBe(35);
        expect(overall(toolLine('10% of data readback to PC'))).toBeNull();
        expect(spReadProgress([])(toolLine('70% of data readback to PC'))).toBeNull();
    });

    it('keeps the evidence a runner decides on', () => {
        const e = noSpFlashEvidence();
        noteSpFlashLine(e, toolLine('Begin'));
        expect(e).toEqual({ completed: false, reachedDevice: false, wroteData: false, downloadSucceeded: false, stoppedBeforeWrite: false });
        noteSpFlashLine(e, toolLine(SP_GENERAL_DONE_LINE));
        expect(e.reachedDevice).toBe(true);
        noteSpFlashLine(e, toolLine('executing DADownloadAll...'));
        expect(e).toMatchObject({ wroteData: true, downloadSucceeded: false });
        noteSpFlashLine(e, toolLine(SP_DOWNLOAD_OK_LINE));
        noteSpFlashLine(e, toolLine(SP_COMPLETE_LINE));
        expect(e).toEqual({ completed: true, reachedDevice: true, wroteData: true, downloadSucceeded: true, stoppedBeforeWrite: false });
    });

    it('takes the tool’s word that it stopped before any write, but only before a download line', () => {
        for (const said of ['Connect BROM failed: S_TIMEOUT(1042)', 'Failed to Connect DA', 'Failed to find USB port', 'PMT changed for the ROM; it must be downloaded.']) {
            const e = noSpFlashEvidence();
            noteSpFlashLine(e, toolLine(said));
            expect(e.stoppedBeforeWrite, said).toBe(true);
        }
        const late = noSpFlashEvidence();
        noteSpFlashLine(late, toolLine('Downloading images...'));
        noteSpFlashLine(late, toolLine('Connect BROM failed'));
        expect(late).toMatchObject({ wroteData: true, stoppedBeforeWrite: false });
        // An error that can come after a write began says nothing either way.
        const other = noSpFlashEvidence();
        noteSpFlashLine(other, toolLine('Download failed.'));
        expect(other.stoppedBeforeWrite).toBe(false);
    });

    // The desktop's Rust runner matches the same strings (apps/desktop/src-tauri/src/spflash.rs); change both together.
    it('pins the strings the runners look for', () => {
        expect([SP_GENERAL_DONE_LINE, SP_COMPLETE_LINE, SP_DOWNLOAD_OK_LINE]).toEqual(['General command exec done!', 'All command exec done!', 'Download Succeeded.']);
    });
});

describe('players without an eMMC id', () => {
    it('reads the first block of a file from debugfs stat, extent-mapped or block-mapped', () => {
        expect(parseStatFirstBlock('Inode: 12   Type: regular\nUser: 0   Group: 0   Size: 2177\nEXTENTS:\n(0):1234\n')).toEqual({ size: 2177, block: 1234 });
        expect(parseStatFirstBlock('Size: 9000\nBLOCKS:\n(0-2):77-79\n')).toEqual({ size: 9000, block: 77 });
        expect(parseStatFirstBlock('Size: 0\nEXTENTS:\n(0):5\n')).toBeNull();
        expect(parseStatFirstBlock('nothing here')).toBeNull();
    });

    it('names a player by its software: same anchor, same name; any difference, another name', async () => {
        const anchor = { path: '/build.prop', block: 1234, blockSize: 4096, length: 2177, sha256: 'a'.repeat(64) };
        const id = await contentUnitId(nodePlatform, anchor, 209715);
        expect(isContentUnit(id)).toBe(true);
        expect(await contentUnitId(nodePlatform, { ...anchor }, 209715)).toBe(id);
        expect(await contentUnitId(nodePlatform, { ...anchor, block: 1235 }, 209715)).not.toBe(id);
        expect(await contentUnitId(nodePlatform, { ...anchor, sha256: 'b'.repeat(64) }, 209715)).not.toBe(id);
        expect(await contentUnitId(nodePlatform, anchor, 209716)).not.toBe(id);
        expect(isContentUnit('1500aa0100a1b2c3d4e5f6012345abcd')).toBe(false);
    });
});

describe('layouts measured through SP Flash Tool', () => {
    const android = manifest.partitions.find((p) => p.name === 'ANDROID')!;
    const start = Number.parseInt(android.physicalStart, 16);
    const size = Number.parseInt(android.size, 16);
    const layout = (shift: number, over: Partial<DeviceLayout> = {}): DeviceLayout => ({
        measured: '2026-12-05T00:00:00.000Z', method: 'test', addressSpace: 'spflash-user', addressShift: shift, windowStart: start,
        android: { start: start + shift, size, end: start + shift + size, uuid: 'u', blocks: size / 4096, blockSize: 4096, mountCount: 1 },
        endMarker: { start: start + shift + size, size: 0x1000, uuid: 'v' }, trustedForWrite: true,
        hex: { androidStart: '', androidSize: '', androidEnd: '' }, ...over,
    });

    it('reads from before the table’s address to past the partition, so a partition on either side is still seen', () => {
        // The tested Y2's partition sits 0x880000 before the scatter's linear address; mtkclient's addresses are 0xb80000 after the table's.
        const window = spFlashWindowForManifest(manifest);
        expect(window).toEqual({ start: start - 0x1400000, length: 0x1400000 + size + 0x1400000 + 0x100000 });
        for (const at of [start - 0x880000, start, start + 0xb80000]) {
            expect(at).toBeGreaterThanOrEqual(window.start);
            expect(at + size + 0x1000).toBeLessThanOrEqual(window.start + window.length);
        }
    });

    it('accepts the scatter’s two addresses for the partition: linear (measured on a Y2) and physical', () => {
        expect(spFlashLayoutProblems(layout(0x1400000), manifest)).toEqual([]);
        expect(spFlashLayoutProblems(layout(0), manifest)).toEqual([]);
        expect(spFlashLayoutProblems(layout(0x1400000 - 512), manifest)).toHaveLength(1);
        expect(spFlashLayoutProblems(layout(-0x1400000), manifest)).toHaveLength(1);
    });

    it('refuses everything else, with the numbers', () => {
        expect(spFlashLayoutProblems(layout(0xb80000), manifest)[0]).toMatch(/found at 0x5d00000, 0xb80000 after the partition table’s address \(0x5180000\)/);
        expect(spFlashLayoutProblems(layout(-0x880000), manifest)[0]).toMatch(/found at 0x4900000, 0x880000 before the partition table’s address \(0x5180000\)/);
        expect(spFlashLayoutProblems(layout(0, { addressSpace: 'mtkclient-linear' }), manifest)[0]).toMatch(/not measured through SP Flash Tool/);
        expect(spFlashLayoutProblems({ ...layout(0), addressSpace: undefined }, manifest)[0]).toMatch(/not measured through SP Flash Tool/);
        expect(spFlashLayoutProblems(layout(0, { endMarker: null }), manifest)[0]).toMatch(/partition after the system partition/);
        const small = layout(0);
        small.android.size -= 0x1000;
        expect(spFlashLayoutProblems(small, manifest)[0]).toMatch(/system filesystem is .* bytes, the partition is/);
    });
});
