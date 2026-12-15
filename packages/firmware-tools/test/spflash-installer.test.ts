// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    DEVICE_DIR, executeWrite, InstallerError, loadDeviceReadReport, loadUnfinishedWrite, ORIGINALS_DIR, planWrite, prepareInstallFromDevice, prepareUpgradeFromDevice, readDeviceSystem,
    UnconfirmedPlayerError, UnfinishedWriteError, WrongPlayerError, type DeviceReadCallbacks, type PrepareCallbacks,
} from '../src/installer.js';
import { PRELOADER_FILE_ENV, preloaderPin } from '../src/da.js';
import type { FirmwareManifest } from '../src/manifest.js';
import type { MtkProgress } from '../src/mtk.js';
import type { FirmwarePlatform } from '../src/platform.js';
import { debugfsScript, findSpFlash, findTool, loadManifest, locateE2fsTools, nodePlatform, run, runSpFlash, sha256File, SPFLASH_DIR_ENV, SPFLASH_LOG_DIR_ENV } from '../src/node.js';
import { androidOnlyScatter, isContentUnit, SP_FLASH_DA, SP_FLASH_EXE, SP_FLASH_SCHEMA, SP_SCATTER_FILE, spFlashXml } from '../src/spflash.js';
import { currentUnit, readUnit } from '../src/units.js';
import { fixture } from './fake-apk.js';

/**
 * The SP Flash Tool path end to end on a synthetic eMMC: a file plays the storage, and a stand-in
 * for flash_tool.exe (test/fixtures/fake-flash-tool.sh) reads the same XML the real tool reads and
 * prints the lines the real tool prints. What this proves is the engine: the session shapes, the
 * order of the sessions, what each result is taken to mean. It cannot prove the real tool behaves
 * like the stand-in; docs/development/flashing-windows.md lists what only a Windows computer and
 * a player can show.
 */
const manifestPath = new URL('../src/manifests/y2-stock-3.2.0-fm.json', import.meta.url).pathname;
const fakeTool = new URL('./fixtures/fake-flash-tool.sh', import.meta.url).pathname;
const mke2fs = await findTool('mke2fs');
const python = await findTool('python3');
const available = Boolean(mke2fs && python && process.platform !== 'win32' && (await locateE2fsTools().catch(() => null)));

const BUILD = '1700000001';
const OFFSET = 0x400000;           // the manifest's linearAddressOffset: the most a shift can be
const ANDROID_PHYS = 0x100000;     // the table's ANDROID address inside the user area
const USER_START = 0x480000;       // where the user area starts in the file that plays the storage
const SYSTEM_MB = 24;
const CACHE_MB = 8;
const SYSTEM_BYTES = SYSTEM_MB << 20;
const SYSTEM_AT = USER_START + ANDROID_PHYS;

async function makeFs(image: string, sizeMb: number, files: Record<string, string> = {}): Promise<void> {
    const made = await run(mke2fs!, ['-q', '-t', 'ext4', '-L', 'system', '-b', '4096', '-O', '^has_journal', image, `${sizeMb}M`]);
    expect(made.code, made.stderr).toBe(0);
    const script = ['mkdir /priv-app', 'mkdir /app'];
    for (const [name, host] of Object.entries(files)) script.push(`cd /${path.dirname(name) === '.' ? '' : path.dirname(name)}`, `write "${host}" ${path.basename(name)}`);
    await debugfsScript(null, image, script, true);
}

interface Rig { dir: string; device: string; toolDir: string; record: string; manifest: FirmwareManifest; apk: string; firmwareDir: string; systemImage: string; preloader: string }

async function buildRig(dir: string, opts: { build?: string; tableSector?: boolean; device?: string } = {}): Promise<Rig> {
    await mkdir(dir, { recursive: true });
    const launcher = path.join(dir, 'MyLauncher.apk');
    const apk = path.join(dir, 'Studio Pocket.apk');
    const buildProp = path.join(dir, 'build.prop');
    await writeFile(launcher, Buffer.alloc(200 * 1024, 0x41));
    await writeFile(apk, fixture('signed-apksigner.apk'));
    await writeFile(buildProp, [`ro.build.version.incremental=eng.build.${opts.build ?? BUILD}`, 'ro.build.display.id=Y2-v9.9.9', `ro.build.fingerprint=Y2/Y2/Y2:4.4.2/KOT49H/${opts.build ?? BUILD}:user/test-keys`, 'fmradio.driver.enable=1', '# comment', ''].join('\n'));
    const systemImage = path.join(dir, 'unit-system.img');
    await makeFs(systemImage, SYSTEM_MB, { 'priv-app/MyLauncher.apk': launcher, 'build.prop': buildProp });
    const cacheImage = path.join(dir, 'unit-cache.img');
    await makeFs(cacheImage, CACHE_MB);

    const device = path.join(dir, opts.device ?? 'emmc.bin');
    const fh = await open(device, 'w');
    await fh.truncate(SYSTEM_AT + SYSTEM_BYTES + (CACHE_MB << 20) + OFFSET + 0x200000);
    await fh.write(await readFile(systemImage), 0, SYSTEM_BYTES, SYSTEM_AT);
    await fh.write(await readFile(cacheImage), 0, CACHE_MB << 20, SYSTEM_AT + SYSTEM_BYTES);
    // The first sector of the user area is a DOS partition table on these players.
    if (opts.tableSector !== false) await fh.write(Buffer.from([0x55, 0xaa]), 0, 2, USER_START + 510);
    await fh.close();

    const toolDir = path.join(dir, 'SP Flash Tool');
    await mkdir(toolDir, { recursive: true });
    await copyFile(fakeTool, path.join(toolDir, SP_FLASH_EXE));
    await chmod(path.join(toolDir, SP_FLASH_EXE), 0o755);
    await writeFile(path.join(toolDir, SP_FLASH_DA), 'not an agent');
    await writeFile(path.join(toolDir, SP_FLASH_SCHEMA), '<schema/>');

    // A stand-in for the player's preloader image; the engine only ever hands it to the tool.
    const preloader = path.join(dir, 'own-preloader.bin');
    await writeFile(preloader, Buffer.alloc(4096, 0x50));

    const base = await loadManifest(manifestPath);
    const manifest: FirmwareManifest = {
        ...base,
        firmwareVersion: 'synthetic',
        linearAddressOffset: `0x${OFFSET.toString(16)}`,
        platform: { ...base.platform, customBuildVersion: opts.build ?? BUILD },
        stockLauncher: { ...base.stockLauncher, sizeBytes: 200 * 1024, sha256: await sha256File(launcher) },
        partitions: base.partitions.map((p) => p.name === 'ANDROID' ? { ...p, physicalStart: `0x${ANDROID_PHYS.toString(16)}`, size: `0x${SYSTEM_BYTES.toString(16)}` } : p.name === 'CACHE' ? { ...p, physicalStart: `0x${(ANDROID_PHYS + SYSTEM_BYTES).toString(16)}` } : p),
    };
    return { dir, device, toolDir, record: path.join(dir, 'sessions.txt'), manifest, apk, firmwareDir: path.join(dir, 'firmware dir'), systemImage, preloader };
}

const ENV_KEYS = [SPFLASH_DIR_ENV, SPFLASH_LOG_DIR_ENV, 'FAKE_SP_DEVICE', 'FAKE_SP_USER_START', 'FAKE_SP_SHIFT', 'FAKE_SP_PMT', 'FAKE_SP_REFUSE', 'FAKE_SP_FAIL', 'FAKE_SP_LINGER', 'FAKE_SP_SILENT', 'FAKE_SP_LOSSY', 'FAKE_SP_LOG_DIR', 'FAKE_SP_RECORD', 'FAKE_SP_NEED_PRELOADER', PRELOADER_FILE_ENV];

function connect(rig: Rig, extra: Record<string, string> = {}): void {
    for (const key of ENV_KEYS) delete process.env[key];
    Object.assign(process.env, { [SPFLASH_DIR_ENV]: rig.toolDir, FAKE_SP_DEVICE: rig.device, FAKE_SP_USER_START: String(USER_START), FAKE_SP_RECORD: rig.record, [PRELOADER_FILE_ENV]: rig.preloader, ...extra });
}

const readCb = (): DeviceReadCallbacks & { lines: string[]; percents: number[] } => {
    const lines: string[] = []; const percents: number[] = [];
    return { lines, percents, log: (l) => { lines.push(l); }, stage: () => undefined, progress: () => undefined, mtk: (p) => { if (p?.phase === 'read' && p.percent !== null) percents.push(p.percent); } };
};
const prepCb = (): PrepareCallbacks => ({ log: () => undefined, stage: () => undefined, progress: () => undefined });
const read = (rig: Rig, cb = readCb()) => readDeviceSystem(nodePlatform, { firmwareDir: rig.firmwareDir, manifests: [rig.manifest], backend: 'spflash' }, cb);
/** A pin for some other model's preloader: this player has none, and nothing is fetched. */
const OTHER_PRELOADER = { ...preloaderPin(), file: 'preloader_other.bin' };
/** A read of a player for which no preloader is known (no override, no pin for its model). */
const readWithoutPreloader = (rig: Rig, cb = readCb()) => {
    delete process.env[PRELOADER_FILE_ENV];
    return readDeviceSystem(nodePlatform, { firmwareDir: rig.firmwareDir, manifests: [rig.manifest], backend: 'spflash', preloaderPin: OTHER_PRELOADER }, cb);
};
const sessions = async (rig: Rig): Promise<string[]> => (await readFile(rig.record, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => line.replace(/ power=.*$/, ''));
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
async function deviceSystem(rig: Rig, device = rig.device): Promise<string> {
    const fh = await open(device, 'r');
    const buf = Buffer.alloc(SYSTEM_BYTES);
    await fh.read(buf, 0, SYSTEM_BYTES, SYSTEM_AT);
    await fh.close();
    return sha(buf);
}
async function prepared(rig: Rig): Promise<void> {
    await read(rig);
    await prepareInstallFromDevice(nodePlatform, { firmwareDir: rig.firmwareDir, apk: rig.apk }, prepCb());
}
const write = async (rig: Rig, action: 'install' | 'restore' | 'upgrade' = 'install', onMtk?: (p: MtkProgress | null, line: string) => void) =>
    executeWrite(nodePlatform, await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action }), onMtk);

describe.skipIf(!available)('setting a player up through SP Flash Tool', () => {
    let dir: string;
    let rig: Rig;
    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'sp-installer-'));
        rig = await buildRig(dir);
        connect(rig);
    });
    afterEach(async () => {
        for (const key of ENV_KEYS) delete process.env[key];
        await rm(dir, { recursive: true, force: true });
    });

    it('reads the player, files it by its software and keeps its system image exactly', async () => {
        const cb = readCb();
        const report = await read(rig, cb);
        expect(report.state).toBe('stock');
        if (report.state !== 'stock') return;
        expect(isContentUnit(report.unitId)).toBe(true);
        expect(report).toMatchObject({ backend: 'spflash', emmcCid: null });
        expect(report.layout).toMatchObject({ addressSpace: 'spflash-user', addressShift: 0, trustedForWrite: true });
        expect(report.layout.android).toMatchObject({ start: ANDROID_PHYS, size: SYSTEM_BYTES });
        expect(report.stockSha256).toBe(await sha256File(rig.systemImage));
        expect(await currentUnit(nodePlatform, rig.firmwareDir)).toBe(report.unitId);
        expect(await readUnit(nodePlatform, rig.firmwareDir, report.unitId)).toMatchObject({ backend: 'spflash', emmcCid: null, anchor: { path: '/build.prop' } });
        expect(cb.lines.some((l) => l.includes('reads this player at the partition table’s own addresses'))).toBe(true);
        expect(cb.percents.at(-1)).toBe(100);
        expect(cb.percents).toEqual([...cb.percents].sort((a, b) => a - b));
        // One session: a scatter that names the preloader image and nothing else, read-backs only.
        expect(await sessions(rig)).toEqual([`scatter=${SP_SCATTER_FILE} roms=auto download=0 reads=1`]);
        expect(await readdir(path.join(rig.firmwareDir, 'tmp'))).toEqual([]);
    });

    it('starts the tool in its own folder with the connection the community uses', async () => {
        await read(rig);
        const line = (await readFile(rig.record, 'utf8')).trim();
        expect(line).toContain('power=WithoutBattery timeout=3600000');
        expect(line.endsWith(`cwd=${await import('node:fs/promises').then((fs) => fs.realpath(rig.toolDir))}`)).toBe(true);
    });

    it('gives the same player the same folder on every read', async () => {
        const first = await read(rig);
        const second = await read(rig);
        expect(second.unitId).toBe(first.unitId);
    });

    it('installs: a check session, then the write, and the player holds the prepared image', async () => {
        await prepared(rig);
        const stock = await deviceSystem(rig);
        const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install' });
        expect(artifacts).toMatchObject({ backend: 'spflash', expectCid: null });
        expect(artifacts.checklist.join('\n')).toMatch(/restarted with the cable in twice/);
        expect(artifacts.checklist.join('\n')).toMatch(/restarts by itself/);
        // The scatter beside the image: ANDROID is the only partition the tool may write.
        const scatter = await readFile(artifacts.spFlash!.scatterFile, 'utf8');
        expect(path.dirname(artifacts.spFlash!.scatterFile)).toBe(path.dirname(artifacts.imagePath));
        expect(scatter.match(/is_download: true/g)).toHaveLength(1);
        expect(scatter).toMatch(new RegExp(`partition_name: ANDROID\\n  file_name: ${path.basename(artifacts.imagePath)}\\n  is_download: true`));

        const phases: string[] = [];
        // Each session is announced before it starts, so a caller can say which restart of the player it is waiting for.
        const announced: string[] = [];
        const outcome = await executeWrite(nodePlatform, artifacts, (p) => { if (p && phases.at(-1) !== p.phase) phases.push(p.phase); }, (session) => { announced.push(`${session} after ${phases.length} phases`); });
        expect(announced).toEqual(['check after 0 phases', expect.stringMatching(/^write after [1-9]\d* phases$/)]);
        expect(outcome).toMatchObject({ code: 0, emmcCid: null, adoption: 'none', wroteData: true, written: 'yes', verification: { ok: true, head: 'match', tail: 'match' } });
        expect(await loadUnfinishedWrite(nodePlatform, rig.firmwareDir, artifacts.unitId)).toBeNull();
        // The check is of the software, and the checklist says what that leaves open.
        expect(artifacts.checklist.join('\n')).toMatch(/the player’s software, not which player it is/);
        expect(artifacts.checklist.join('\n')).toMatch(/whichever player answers the second time/);
        expect(await deviceSystem(rig)).not.toBe(stock);
        expect(await deviceSystem(rig)).toBe(await sha256File(artifacts.imagePath));
        expect((await sessions(rig)).slice(1)).toEqual([
            `scatter=${SP_SCATTER_FILE} roms=auto download=0 reads=3`,
            `scatter=${SP_SCATTER_FILE} roms=auto download=1 reads=2`,
        ]);
        expect(phases.filter((p) => p === 'waiting')).toHaveLength(2);
        expect(phases.indexOf('write')).toBeGreaterThan(phases.indexOf('read'));
        expect((await readdir(path.join(path.dirname(path.dirname(artifacts.imagePath)), DEVICE_DIR))).filter((f) => f.startsWith('check-'))).toEqual([]);
    });

    it('recognises the player after the install, upgrades it, and restores its original', async () => {
        await prepared(rig);
        const stock = await deviceSystem(rig);
        const unit = await currentUnit(nodePlatform, rig.firmwareDir);
        expect((await write(rig)).verification.ok).toBe(true);

        const again = await read(rig);
        expect(again).toMatchObject({ state: 'studiopocket', unitId: unit, backend: 'spflash' });

        // An upgrade: a newer APK signed with the same key goes over the installed one, through the same two sessions.
        const newer = path.join(dir, 'StudioPocket newer.apk');
        await writeFile(newer, fixture('signed-jarsigner.apk'));
        const upgrade = await prepareUpgradeFromDevice(nodePlatform, { firmwareDir: rig.firmwareDir, apk: newer }, prepCb());
        expect(upgrade.verification.ok).toBe(true);
        expect((await write(rig, 'upgrade')).verification.ok).toBe(true);
        expect(await deviceSystem(rig)).toBe(upgrade.output.sha256);
        expect(await read(rig)).toMatchObject({ state: 'studiopocket', unitId: unit, installedApkSha256: await sha256File(newer) });

        const restored = await write(rig, 'restore');
        expect(restored.verification.ok).toBe(true);
        expect(await deviceSystem(rig)).toBe(stock);
        expect(await loadDeviceReadReport(nodePlatform, rig.firmwareDir)).not.toBeNull();
    });

    it('reads the whole image back when asked', async () => {
        await prepared(rig);
        const outcome = await executeWrite(nodePlatform, await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install', verify: 'full' }));
        expect(outcome.verification).toMatchObject({ ok: true, full: 'match' });
        expect((await sessions(rig)).at(-1)).toBe(`scatter=${SP_SCATTER_FILE} roms=auto download=1 reads=3`);
    });

    it('a real Y2: the tool reads back at the scatter’s linear addresses, and the player is read, written and verified there', async () => {
        // Measured on a Y2 on 2026-12-14: the system partition answers linearAddressOffset after the table's address.
        connect(rig, { FAKE_SP_SHIFT: String(OFFSET) });
        const cb = readCb();
        const report = await read(rig, cb);
        expect(report.layout).toMatchObject({ addressSpace: 'spflash-user', addressShift: OFFSET, trustedForWrite: true, android: { start: 0x100000 + OFFSET } });
        expect(cb.lines.some((l) => l.includes('reads this player at the scatter’s linear addresses (0x400000 after the partition table’s)'))).toBe(true);
        await prepareInstallFromDevice(nodePlatform, { firmwareDir: rig.firmwareDir, apk: rig.apk }, prepCb());
        const stock = await deviceSystem(rig);
        const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install' });
        const outcome = await executeWrite(nodePlatform, artifacts);
        expect(outcome).toMatchObject({ code: 0, wroteData: true, written: 'yes', verification: { ok: true, head: 'match', tail: 'match' } });
        expect(await deviceSystem(rig)).not.toBe(stock);
        expect(await deviceSystem(rig)).toBe(await sha256File(artifacts.imagePath));
    });

    describe('a player whose system partition is not at the partition table’s address', () => {
        const SHIFT = 0x80000;

        it('is read, reported with its numbers, and nothing is kept: later in the tool’s counting', async () => {
            connect(rig, { FAKE_SP_SHIFT: String(SHIFT) });
            const cb = readCb();
            await expect(read(rig, cb)).rejects.toThrow(/cannot be set up through SP Flash Tool: the system partition was found at 0x180000, 0x80000 after the partition table’s address \(0x100000\).*please report these numbers/s);
            expect(cb.lines.some((l) => l.includes('0x80000 bytes after the partition table’s address'))).toBe(true);
            expect(await currentUnit(nodePlatform, rig.firmwareDir)).toBeNull();
        });

        it('is read and reported when it lies before the table’s address, as on a player whose table is not the scatter’s', async () => {
            // The storage starts later in the file, so the system partition answers at a lower address.
            connect(rig, { FAKE_SP_USER_START: String(USER_START + SHIFT) });
            await expect(read(rig)).rejects.toThrow(/found at 0x80000, 0x80000 before the partition table’s address \(0x100000\)/);
            expect(await currentUnit(nodePlatform, rig.firmwareDir)).toBeNull();
        });

        it('says where it looked when the partition is nowhere in the window', async () => {
            connect(rig, { FAKE_SP_USER_START: String(USER_START + 0x200000) });
            await expect(read(rig)).rejects.toThrow(/system partition was not found between 0x0 and 0x500000/);
        });

        it('refuses to plan a write for a kept layout that says so', async () => {
            await prepared(rig);
            const unit = (await currentUnit(nodePlatform, rig.firmwareDir))!;
            const file = path.join(rig.firmwareDir, 'units', unit, DEVICE_DIR, 'device-identity.json');
            const report = JSON.parse(await readFile(file, 'utf8'));
            report.layout.android.start += SHIFT;
            report.layout.android.end += SHIFT;
            await writeFile(file, JSON.stringify(report));
            await expect(planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'restore' })).rejects.toThrow(/only supported where it is at the table’s address or its linear address \(0x500000\)/);
        });
    });

    it('keeps every distinct original of players that share a software folder', async () => {
        const first = await read(rig);
        const firstSha = await sha256File(rig.systemImage);
        // A second player with the same factory software: the same folder, another image.
        const twin = await buildRig(path.join(dir, 'twin'));
        const twinSha = await sha256File(twin.systemImage);
        expect(twinSha).not.toBe(firstSha);
        connect(rig, { FAKE_SP_DEVICE: twin.device });
        const cb = readCb();
        const second = await read(rig, cb);
        expect(second.unitId).toBe(first.unitId);
        if (second.state === 'stock') expect(second.stockSha256).toBe(twinSha);
        const originals = path.join(rig.firmwareDir, 'units', first.unitId, ORIGINALS_DIR);
        expect(await readdir(originals)).toEqual([firstSha.slice(0, 16)]);
        expect(await sha256File(path.join(originals, firstSha.slice(0, 16), 'system.img'))).toBe(firstSha);
        expect(JSON.parse(await readFile(path.join(originals, firstSha.slice(0, 16), 'device-identity.json'), 'utf8')).stockSha256).toBe(firstSha);
        expect(cb.lines.some((l) => /another original with the same factory software/.test(l))).toBe(true);
        // The first player again: its original comes back to stock/, and there is still one folder per image.
        connect(rig);
        await read(rig);
        expect(await readdir(originals)).toEqual([twinSha.slice(0, 16)]);
        expect((await loadDeviceReadReport(nodePlatform, rig.firmwareDir))?.stockSha256).toBe(firstSha);
        // Reading the same player twice keeps nothing extra.
        await read(rig);
        expect(await readdir(originals)).toEqual([twinSha.slice(0, 16)]);
    });

    it('writes nothing to a player that carries other software', async () => {
        await prepared(rig);
        const other = await buildRig(path.join(dir, 'other'), { build: '1700000999' });
        const before = await deviceSystem(other);
        connect(rig, { FAKE_SP_DEVICE: other.device });
        await expect(write(rig)).rejects.toThrow(WrongPlayerError);
        expect(await deviceSystem(other)).toBe(before);
        expect((await sessions(rig)).filter((l) => l.includes('download=1'))).toEqual([]);
    });

    it('writes nothing when the check session cannot reach the player', async () => {
        await prepared(rig);
        const before = await deviceSystem(rig);
        connect(rig, { FAKE_SP_FAIL: 'connect' });
        await expect(write(rig)).rejects.toThrow(UnconfirmedPlayerError);
        expect(await deviceSystem(rig)).toBe(before);
    });

    describe('a write that did not finish', () => {
        const zeroSystemHead = async (device: string) => {
            const fh = await open(device, 'r+');
            await fh.write(Buffer.alloc(1 << 20), 0, 1 << 20, SYSTEM_AT);
            await fh.close();
        };

        it('is remembered, and a player it left unreadable can still be written again', async () => {
            await prepared(rig);
            const unit = (await currentUnit(nodePlatform, rig.firmwareDir))!;
            connect(rig, { FAKE_SP_FAIL: 'download' });
            const failed = await write(rig);
            expect(failed).toMatchObject({ written: 'yes', verification: { ok: false } });
            expect(await loadUnfinishedWrite(nodePlatform, rig.firmwareDir, unit)).toMatchObject({ action: 'install' });

            // The interruption left nothing the check can read.
            await zeroSystemHead(rig.device);
            connect(rig);
            await expect(write(rig)).rejects.toThrow(UnfinishedWriteError);
            await expect(write(rig, 'restore')).rejects.toThrow(/last write to this player did not finish.*without this check/s);
            expect((await sessions(rig)).filter((l) => l.includes('download=1'))).toHaveLength(1);

            const repair = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'restore', repairUnfinishedWrite: true });
            expect(repair.spFlash!.check).toBeNull();
            expect(repair.checklist.join('\n')).toMatch(/last write to this player did not finish/);
            expect(await executeWrite(nodePlatform, repair)).toMatchObject({ code: 0, verification: { ok: true } });
            expect(await deviceSystem(rig)).toBe(await sha256File(rig.systemImage));
            expect(await loadUnfinishedWrite(nodePlatform, rig.firmwareDir, unit)).toBeNull();
        });

        it('is the only thing that lets the desktop’s repair leave the check out', async () => {
            await prepared(rig);
            await expect(planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install', repairUnfinishedWrite: true })).rejects.toThrow(/no unfinished write is recorded/);
            // And an unreadable player with no such record is still simply refused.
            await zeroSystemHead(rig.device);
            await expect(write(rig)).rejects.toThrow(WrongPlayerError);
        });

        it('stays remembered when a later attempt stops before writing', async () => {
            await prepared(rig);
            const unit = (await currentUnit(nodePlatform, rig.firmwareDir))!;
            const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install', skipPlayerCheck: true });
            connect(rig, { FAKE_SP_FAIL: 'download' });
            await executeWrite(nodePlatform, artifacts);
            connect(rig, { FAKE_SP_FAIL: 'connect' });
            expect(await executeWrite(nodePlatform, artifacts)).toMatchObject({ written: 'no', wroteData: false });
            expect(await loadUnfinishedWrite(nodePlatform, rig.firmwareDir, unit)).not.toBeNull();
        });
    });

    it('can leave the check out when told to: one session', async () => {
        await prepared(rig);
        const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install', skipPlayerCheck: true });
        expect(artifacts.spFlash!.check).toBeNull();
        expect(artifacts.checklist.join('\n')).toMatch(/check of the connected player’s software was switched off/);
        expect((await executeWrite(nodePlatform, artifacts)).verification.ok).toBe(true);
        expect((await sessions(rig)).slice(1)).toEqual([`scatter=${SP_SCATTER_FILE} roms=auto download=1 reads=2`]);
    });

    describe('a tool that will not take a session the way it is first offered', () => {
        it('falls back to the tool’s own search for images, then to no scatter, without involving the player', async () => {
            connect(rig, { FAKE_SP_REFUSE: 'rom-list' });
            const cb = readCb();
            expect((await readWithoutPreloader(rig, cb)).state).toBe('stock');
            expect(await sessions(rig)).toEqual([`scatter=${SP_SCATTER_FILE} roms=list download=0 reads=1`, `scatter=${SP_SCATTER_FILE} roms=auto download=0 reads=1`]);
            expect(cb.lines.some((l) => /stopped before it looked for the player.*trying again with the partition table loaded/.test(l))).toBe(true);

            await rm(rig.record);
            connect(rig, { FAKE_SP_REFUSE: 'rom-list,autoload-missing' });
            expect((await readWithoutPreloader(rig)).state).toBe('stock');
            expect(await sessions(rig)).toEqual([`scatter=${SP_SCATTER_FILE} roms=list download=0 reads=1`, `scatter=${SP_SCATTER_FILE} roms=auto download=0 reads=1`, 'scatter=- roms=auto download=0 reads=1']);
        });

        it('says so when no shape is accepted', async () => {
            connect(rig, { FAKE_SP_REFUSE: 'rom-list,autoload-missing,no-scatter' });
            await expect(readWithoutPreloader(rig)).rejects.toThrow(/could not read the player \(SP Flash Tool exit -2\)/);
            expect(await sessions(rig)).toHaveLength(3);
        });

        it('does not try another shape once the tool has looked for the player', async () => {
            connect(rig, { FAKE_SP_FAIL: 'connect' });
            await expect(read(rig)).rejects.toThrow(/could not read the player \(SP Flash Tool exit 1\).*not seen in time/s);
            expect(await sessions(rig)).toHaveLength(1);
        });
    });

    describe('a player whose memory the tool must set up from its preloader image (every real Y2)', () => {
        it('is read: the preloader image is loaded with the partition table, and nothing in the session writes it', async () => {
            connect(rig, { FAKE_SP_NEED_PRELOADER: '1' });
            const cb = readCb();
            const before = await sha256File(rig.device);
            expect((await read(rig, cb)).state).toBe('stock');
            expect(await sessions(rig)).toEqual([`scatter=${SP_SCATTER_FILE} roms=auto download=0 reads=1`]);
            expect(cb.lines.some((l) => l.includes(`Using the preloader at ${rig.preloader}`))).toBe(true);
            expect(await sha256File(rig.device)).toBe(before);
        });

        it('falls back to the player’s own partition table with the preloader beside it', async () => {
            // The first shape names one image; a tool that wants every downloadable image is given the stock table next.
            connect(rig, { FAKE_SP_NEED_PRELOADER: '1', FAKE_SP_REFUSE: 'autoload-single' });
            const cb = readCb();
            expect((await read(rig, cb)).state).toBe('stock');
            expect(await sessions(rig)).toHaveLength(2);
            expect(cb.lines.some((l) => /trying again with the player’s own partition table and the preloader image loaded/.test(l))).toBe(true);
        });

        it('without a preloader: says the tool could not set up the player’s memory, and that nothing was changed', async () => {
            connect(rig, { FAKE_SP_NEED_PRELOADER: '1' });
            const cb = readCb();
            await expect(readWithoutPreloader(rig, cb)).rejects.toThrow(/could not read the player \(SP Flash Tool exit 1\).*could not set up the player’s memory.*Nothing was read or written/s);
            expect(cb.lines.some((l) => l.includes('no preloader is known for this player'))).toBe(true);
            // The tool found the player, so no other shape is tried.
            expect(await sessions(rig)).toHaveLength(1);
        });

        it('the check before a write loads the preloader too, and the write’s own table is back in place afterwards', async () => {
            await prepared(rig);
            const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install' });
            const sp = artifacts.spFlash!;
            expect(sp.checkScatterText).toMatch(/partition_name: PRELOADER\n {2}file_name: preloader_eastaeon82_wet_kk\.bin\n {2}is_download: true/);
            expect(sp.scatterText).toMatch(/partition_name: PRELOADER\n {2}file_name: NONE\n {2}is_download: false/);
            connect(rig, { FAKE_SP_NEED_PRELOADER: '1' });
            const stock = await deviceSystem(rig);
            await rm(rig.record, { force: true });
            const outcome = await executeWrite(nodePlatform, artifacts);
            // The check session passed with the preloader loaded. The write session loads only ANDROID
            // (nothing else may be marked for download), so this stand-in stops it before it writes.
            // Whether the real tool does the same is what the next run on a player will show.
            expect((await sessions(rig)).map((l) => l.replace(/^.* download=/, 'download='))).toEqual(['download=0 reads=3', 'download=1 reads=2']);
            expect(outcome.verification.ok).toBe(false);
            expect(outcome.verification.detail).toMatch(/stopped before it wrote anything.*could not set up the player’s memory/s);
            expect(await deviceSystem(rig)).toBe(stock);
            expect(await readFile(sp.scatterFile, 'utf8')).toBe(sp.scatterText);
            expect(await readdir(path.dirname(sp.scatterFile))).not.toContain('preloader_eastaeon82_wet_kk.bin');
            expect(await loadUnfinishedWrite(nodePlatform, rig.firmwareDir, artifacts.unitId)).toBeNull();
        });

        it('a write is refused when the table beside the image is not the planned one', async () => {
            await prepared(rig);
            const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install', skipPlayerCheck: true });
            const stock = await deviceSystem(rig);
            await writeFile(artifacts.spFlash!.scatterFile, artifacts.spFlash!.scatterText!.replace('is_download: false', 'is_download: true'));
            await expect(executeWrite(nodePlatform, artifacts)).rejects.toThrow(/not the one that was planned. Nothing was written/);
            expect(await deviceSystem(rig)).toBe(stock);
        });
    });

    describe('what a write’s ending is taken to mean', () => {
        it('a refused partition table: nothing was written', async () => {
            await prepared(rig);
            const before = await deviceSystem(rig);
            connect(rig, { FAKE_SP_PMT: 'ANDROID:0x200000:0x1800000' });
            const outcome = await write(rig);
            expect(outcome.verification.ok).toBe(false);
            expect(outcome.verification.detail).toMatch(/stopped before it wrote anything.*partition table on this player is not the one this software expects/s);
            expect(outcome).toMatchObject({ written: 'no', wroteData: false });
            expect(await deviceSystem(rig)).toBe(before);
            expect(await loadUnfinishedWrite(nodePlatform, rig.firmwareDir, (await currentUnit(nodePlatform, rig.firmwareDir))!)).toBeNull();
        });

        it('a real Y2: the player’s table gives the music storage its real size; the scatter is given it and the write goes through on the second start', async () => {
            await prepared(rig);
            const stock = await deviceSystem(rig);
            // FAT starts where the scatter says (0x72380000 + the linear offset) and is 0x15dc00000 long on the player; the scatter says 0x0.
            connect(rig, { FAKE_SP_PMT: `FAT:0x${(0x72380000 + OFFSET).toString(16)}:0x15dc00000` });
            const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install' });
            expect(artifacts.spFlash!.scatterText).toMatch(/partition_name: FAT\n(?: {2}.*\n)*? {2}partition_size: 0x0\n/);
            const said: string[] = [];
            const announced: string[] = [];
            const outcome = await executeWrite(nodePlatform, artifacts, (_p, line) => { said.push(line); }, (session) => { announced.push(session); });
            expect(announced).toEqual(['check', 'write', 'write']);
            expect(said.some((l) => /gives FAT the size 0x15dc00000 where the scatter leaves it open\. Nothing was written/.test(l))).toBe(true);
            expect(outcome).toMatchObject({ code: 0, written: 'yes', verification: { ok: true } });
            expect(await deviceSystem(rig)).not.toBe(stock);
            const scatter = await readFile(artifacts.spFlash!.scatterFile, 'utf8');
            expect(scatter).toMatch(/partition_name: FAT\n(?: {2}.*\n)*? {2}partition_size: 0x15dc00000\n/);
            expect(scatter.match(/is_download: true/g)).toHaveLength(1);
            // The pool after it is placed where it really is, at FAT's end, which the tool leaves out of its comparison.
            const fatEnd = 0x72380000 + 0x15dc00000;
            expect(scatter).toContain(`  linear_start_addr: 0x${(fatEnd + OFFSET).toString(16)}\n  physical_start_addr: 0x${fatEnd.toString(16)}\n  partition_size: 0x1500000\n`);
            expect(scatter.replace('partition_size: 0x15dc00000', 'partition_size: 0x0').replace(`linear_start_addr: 0x${(fatEnd + OFFSET).toString(16)}`, 'linear_start_addr: 0xffff00a8').replace(`physical_start_addr: 0x${fatEnd.toString(16)}`, 'physical_start_addr: 0xffff00a8')).toBe(androidOnlyScatter(rig.manifest, path.basename(artifacts.imagePath)));
            // The next write on this computer starts with the player's figure: no refused first try.
            const again = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'restore' });
            expect(again.spFlash!.scatterText).toMatch(/partition_size: 0x15dc00000\n/);
            const second: string[] = [];
            expect((await executeWrite(nodePlatform, again, undefined, (session) => { second.push(session); })).verification.ok).toBe(true);
            expect(second).toEqual(['check', 'write']);
        });

        it('a real Y2: the line that names the refused partition is only in the tool’s own log, and the write still goes through on the second start', async () => {
            await prepared(rig);
            const stock = await deviceSystem(rig);
            const logs = path.join(dir, 'SP_FT_Logs');
            // As on the desktop: the pipes carry the tool's error, its own log alone names FAT and the figures.
            connect(rig, { FAKE_SP_PMT: `FAT:0x${(0x72380000 + OFFSET).toString(16)}:0x15dc00000`, FAKE_SP_LOSSY: '1', FAKE_SP_LOG_DIR: logs, [SPFLASH_LOG_DIR_ENV]: logs });
            const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install' });
            const announced: string[] = [];
            const outcome = await executeWrite(nodePlatform, artifacts, undefined, (session) => { announced.push(session); });
            expect(announced).toEqual(['check', 'write', 'write']);
            expect(outcome).toMatchObject({ code: 0, written: 'yes', verification: { ok: true } });
            expect(await deviceSystem(rig)).not.toBe(stock);
        });

        it('a refusal the engine cannot answer says which partition and which figures', async () => {
            await prepared(rig);
            const before = await deviceSystem(rig);
            // CACHE starts somewhere else on this player: not a change this engine makes.
            connect(rig, { FAKE_SP_PMT: 'CACHE:0x200000:0x7e00000' });
            const announced: string[] = [];
            const outcome = await executeWrite(nodePlatform, await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install' }), undefined, (session) => { announced.push(session); });
            expect(announced).toEqual(['check', 'write']);
            expect(outcome).toMatchObject({ written: 'no', verification: { ok: false } });
            expect(outcome.verification.detail).toMatch(/PMT changed for <CACHE>: addr<0x200000>-->addr<0x[0-9a-f]+>, len<0x7e00000>-->len<0x[0-9a-f]+>/);
            expect(await deviceSystem(rig)).toBe(before);
        });

        it('a player that never answers the write session: nothing was written', async () => {
            await prepared(rig);
            const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install', skipPlayerCheck: true });
            connect(rig, { FAKE_SP_FAIL: 'connect' });
            expect(await executeWrite(nodePlatform, artifacts)).toMatchObject({ written: 'no', wroteData: false, verification: { ok: false } });
        });

        describe('when the lines of the download never reach the pipes', () => {
            const skipCheck = async () => planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install', skipPlayerCheck: true });

            it('a failed session is never called untouched', async () => {
                await prepared(rig);
                const artifacts = await skipCheck();
                const before = await deviceSystem(rig);
                connect(rig, { FAKE_SP_FAIL: 'download', FAKE_SP_LOSSY: '1' });
                const outcome = await executeWrite(nodePlatform, artifacts);
                expect(outcome).toMatchObject({ written: 'unknown', wroteData: true, verification: { ok: false } });
                expect(outcome.verification.detail).toMatch(/does not show whether the write had begun.*possibly half-written/s);
                expect(await deviceSystem(rig)).not.toBe(before);
                expect(await loadUnfinishedWrite(nodePlatform, rig.firmwareDir, artifacts.unitId)).not.toBeNull();
            });

            it('the tool’s own log settles it when there is one', async () => {
                await prepared(rig);
                const artifacts = await skipCheck();
                const logs = path.join(dir, 'SP_FT_Logs');
                connect(rig, { FAKE_SP_FAIL: 'download', FAKE_SP_LOSSY: '1', FAKE_SP_LOG_DIR: logs, [SPFLASH_LOG_DIR_ENV]: logs });
                expect(await executeWrite(nodePlatform, artifacts)).toMatchObject({ written: 'yes', verification: { ok: false } });
                // A good write whose success line was lost on the pipes is verified from the same log.
                connect(rig, { FAKE_SP_LOSSY: '1', FAKE_SP_LOG_DIR: logs, [SPFLASH_LOG_DIR_ENV]: logs });
                expect(await executeWrite(nodePlatform, artifacts)).toMatchObject({ code: 0, written: 'yes', verification: { ok: true } });
            });

            it('matching read-backs alone do not make a verified write', async () => {
                await prepared(rig);
                const artifacts = await skipCheck();
                connect(rig, { FAKE_SP_LOSSY: '1' });
                const outcome = await executeWrite(nodePlatform, artifacts);
                expect(outcome.code).not.toBe(0);
                expect(outcome.verification).toMatchObject({ ok: false, head: 'match', tail: 'match' });
                expect(outcome.verification.detail).toMatch(/read-backs match the image, but SP Flash Tool did not say the write succeeded/);
            });
        });

        it('read-backs left by an earlier attempt never stand in for this one’s', async () => {
            await prepared(rig);
            const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install', skipPlayerCheck: true });
            expect((await executeWrite(nodePlatform, artifacts)).verification.ok).toBe(true);
            connect(rig, { FAKE_SP_FAIL: 'connect' });
            expect((await executeWrite(nodePlatform, artifacts)).verification).toMatchObject({ ok: false, head: 'missing', tail: 'missing' });
        });

        it('a cancelled session keeps what the tool had said', async () => {
            await prepared(rig);
            const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install' });
            const stopAt = (session: string, spFlash: NonNullable<Awaited<ReturnType<NonNullable<FirmwarePlatform['runSpFlash']>>>['spFlash']>): FirmwarePlatform => ({
                ...nodePlatform,
                runSpFlash: async (plan, onLog) => plan.id.endsWith('-check') === (session === 'check') ? { code: 1, cancelled: true, spFlash, stdout: '', stderr: '' } : nodePlatform.runSpFlash!(plan, onLog),
            });
            const waiting = { reachedDevice: true, wroteData: false, downloadSucceeded: false };
            await expect(executeWrite(stopAt('check', waiting), artifacts)).rejects.toThrow('cancelled');
            // Cancelled while the tool's own log shows no download: nothing was written, and it says so.
            expect(await executeWrite(stopAt('write', { ...waiting, ownLog: true }), artifacts)).toMatchObject({ cancelled: true, written: 'no', verification: { ok: false, detail: 'SP Flash Tool was cancelled before it wrote anything' } });
            // Cancelled with no such account: unknown, never "untouched".
            expect(await executeWrite(stopAt('write', waiting), artifacts)).toMatchObject({ cancelled: true, written: 'unknown', wroteData: true });
            expect(await executeWrite(stopAt('write', { ...waiting, wroteData: true }), artifacts)).toMatchObject({ cancelled: true, written: 'yes' });
        });

        it('a download that stops half-way: possibly half-written', async () => {
            await prepared(rig);
            connect(rig, { FAKE_SP_FAIL: 'download' });
            const outcome = await write(rig);
            expect(outcome.code).not.toBe(0);
            expect(outcome.verification.ok).toBe(false);
            expect(outcome.verification.detail).toMatch(/possibly half-written: write again, or restore/);
        });

        it('a download that succeeded but could not be read back: written, not confirmed', async () => {
            await prepared(rig);
            // The check session must pass, so only the write session's read-back fails.
            const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install', skipPlayerCheck: true });
            connect(rig, { FAKE_SP_FAIL: 'readback' });
            const outcome = await executeWrite(nodePlatform, artifacts);
            expect(outcome.verification.ok).toBe(false);
            expect(outcome.verification.detail).toMatch(/said the write succeeded, but the read-back that confirms it did not finish/);
        });

        it('a tool that dies after a good write and good read-backs: verified, with a note', async () => {
            await prepared(rig);
            const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install', skipPlayerCheck: true });
            connect(rig, { FAKE_SP_FAIL: 'after-download' });
            const outcome = await executeWrite(nodePlatform, artifacts);
            expect(outcome).toMatchObject({ code: 0, verification: { ok: true } });
            expect(outcome.verification.detail).toMatch(/did not finish cleanly afterwards \(exit 3\).*restart it by hand/);
            expect(await deviceSystem(rig)).toBe(await sha256File(artifacts.imagePath));
        });

        it('a tool that finishes but exits non-zero: its last line decides', async () => {
            await prepared(rig);
            const artifacts = await planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install', skipPlayerCheck: true });
            connect(rig, { FAKE_SP_FAIL: 'exit-code' });
            expect(await executeWrite(nodePlatform, artifacts)).toMatchObject({ code: 0, verification: { ok: true } });
        });
    });

    it('refuses a folder whose name the tool cannot open, before anything runs', async () => {
        const odd = { ...rig, firmwareDir: path.join(dir, 'Zoë', 'firmware') };
        await expect(read(odd)).rejects.toThrow(/letters outside plain English/);
        await expect(read(odd)).rejects.toThrow(InstallerError);
        expect(await sessions(rig)).toEqual([]);
    });

    it('never mixes the two tools’ addresses', async () => {
        await prepared(rig);
        const unit = (await currentUnit(nodePlatform, rig.firmwareDir))!;
        const layoutFile = path.join(rig.firmwareDir, 'units', unit, DEVICE_DIR, 'device-identity.json');
        const report = JSON.parse(await readFile(layoutFile, 'utf8'));
        delete report.layout.addressSpace;
        await writeFile(layoutFile, JSON.stringify(report));
        await expect(planWrite(nodePlatform, { firmwareDir: rig.firmwareDir, action: 'install' })).rejects.toThrow(/belongs to the other flashing tool/);
    });
});

describe.skipIf(!python || process.platform === 'win32')('the SP Flash Tool runner', () => {
    let dir: string;
    let toolDir: string;
    let device: string;
    const plan = (id: string, file: string) => {
        const session = { chip: 'MT6582', daFile: path.join(toolDir, SP_FLASH_DA), reads: [{ start: 0, length: 0x1000, file }] };
        return { id, dir: path.join(dir, 'plans'), xml: spFlashXml(session), session };
    };
    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'sp-runner-'));
        toolDir = path.join(dir, 'tool');
        await mkdir(toolDir);
        await copyFile(fakeTool, path.join(toolDir, SP_FLASH_EXE));
        await chmod(path.join(toolDir, SP_FLASH_EXE), 0o755);
        await writeFile(path.join(toolDir, SP_FLASH_DA), 'x');
        await writeFile(path.join(toolDir, SP_FLASH_SCHEMA), 'x');
        device = path.join(dir, 'emmc.bin');
        await writeFile(device, Buffer.alloc(0x2000, 0x5a));
        for (const key of ENV_KEYS) delete process.env[key];
        Object.assign(process.env, { [SPFLASH_DIR_ENV]: toolDir, FAKE_SP_DEVICE: device });
    });
    afterEach(async () => {
        for (const key of ENV_KEYS) delete process.env[key];
        await rm(dir, { recursive: true, force: true });
    });

    it('finds the tool only in the folder it is told, and only when the folder is whole', async () => {
        expect(await findSpFlash({})).toMatchObject({ ok: false, reason: 'not-set' });
        expect(await findSpFlash({ [SPFLASH_DIR_ENV]: toolDir })).toMatchObject({ ok: true, toolDir, daFile: path.join(toolDir, SP_FLASH_DA) });
        await rm(path.join(toolDir, SP_FLASH_SCHEMA));
        const found = await findSpFlash({ [SPFLASH_DIR_ENV]: toolDir });
        expect(found).toMatchObject({ ok: false, reason: 'incomplete' });
        expect(found.detail).toContain(`${SP_FLASH_SCHEMA} missing`);
    });

    it('runs a session, passes every line on and reports what it saw', async () => {
        const out = path.join(dir, 'out.bin');
        const lines: string[] = [];
        const result = await runSpFlash(plan('one', out), (l) => lines.push(l));
        expect(result).toMatchObject({ code: 0, spFlash: { reachedDevice: true, wroteData: false, downloadSucceeded: false } });
        expect((await stat(out)).size).toBe(0x1000);
        expect(lines.at(-1)).toContain('All command exec done!');
        expect(await readFile(path.join(dir, 'plans', 'one.xml'), 'utf8')).toContain('<flashtool-config');
    });

    it('ends a tool that keeps running after its last line, and still counts the session', async () => {
        process.env.FAKE_SP_LINGER = '30';
        const started = Date.now();
        const result = await runSpFlash(plan('linger', path.join(dir, 'out.bin')), () => undefined, { graceMs: 200 });
        expect(result.code).toBe(0);
        expect(Date.now() - started).toBeLessThan(10_000);
    });

    it('reports the tool’s own exit code for a session that did not finish', async () => {
        process.env.FAKE_SP_FAIL = 'connect';
        const result = await runSpFlash(plan('fail', path.join(dir, 'out.bin')), () => undefined);
        expect(result).toMatchObject({ code: 1, spFlash: { reachedDevice: true, wroteData: false } });
        process.env.FAKE_SP_FAIL = '';
        process.env.FAKE_SP_REFUSE = 'no-scatter';
        expect(await runSpFlash(plan('refused', path.join(dir, 'out.bin')), () => undefined)).toMatchObject({ code: -2, spFlash: { reachedDevice: false } });
    });

    it('falls back to the tool’s own log when nothing reached the pipes', async () => {
        const logs = path.join(dir, 'SP_FT_Logs');
        Object.assign(process.env, { FAKE_SP_SILENT: '1', FAKE_SP_LOG_DIR: logs, [SPFLASH_LOG_DIR_ENV]: logs });
        const lines: string[] = [];
        const result = await runSpFlash(plan('silent', path.join(dir, 'out.bin')), (l) => lines.push(l));
        expect(result).toMatchObject({ code: 0, spFlash: { reachedDevice: true } });
        expect(lines.some((l) => l.includes('All command exec done!'))).toBe(true);
    });

    it('says nothing about how far a session got when it saw no output at all', async () => {
        process.env.FAKE_SP_SILENT = '1';
        const result = await runSpFlash(plan('mute', path.join(dir, 'out.bin')), () => undefined);
        expect(result.code).toBe(1);
        expect(result.spFlash).toBeUndefined();
    });

    it('answers -1 when the tool cannot be started', async () => {
        await rm(path.join(toolDir, SP_FLASH_EXE));
        const lines: string[] = [];
        expect((await runSpFlash(plan('none', path.join(dir, 'out.bin')), (l) => lines.push(l))).code).toBe(-1);
        expect(lines[0]).toMatch(/not a usable SP Flash Tool v5 folder/);
    });
});
