// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

import { acceptApk, inspectApkFile } from './apk.js';
import { ALREADY_RUNS_STUDIO_POCKET, identifyDeviceImage, type DeviceIdentity } from './device.js';
import { DRAM_CONFIG_LINE, ensureDownloadAgent, ensurePreloader, PRELOADER_DETECTED_LINE, PreloaderNeededError, preloaderOverride, type DownloadAgentPin } from './da.js';
import { debugfsQuery, e2fsck, ToolError } from './e2fs.js';
import { InstallerError } from './errors.js';
import { buildFlashPlan, checkCompatibility, type FlashPlan } from './flashplan.js';
import { parseSuperblock } from './ext4.js';
import { addressSpaceOf, LayoutError, measureLayout, spFlashLayoutProblems, spFlashWindowForManifest, windowForManifest, writeLayout, type DeviceLayout, type ReadWindow } from './layout.js';
import { targetPartition, type FirmwareManifest } from './manifest.js';
import { cidTail, HEAD_TAIL_BYTES, parseEmmcCid, parseMtkLine, readWindowPlan, UNCHECKED_TOOL_LINE, writePlan, type MtkProgress } from './mtk.js';
import { patchSystemImage, quoteHostPath, TARGET_APK } from './patch.js';
import type { FirmwarePlatform, MtkPlan, RunResult, SpFlashPlan } from './platform.js';
import { parseScatter } from './scatter.js';
import {
    anchorMatches, androidOnlyScatter, contentUnitId, parsePmtChange, withPlayerPartitionSize, type PmtChange, isContentUnit, lastSpFlashError, locateAnchor, parseSpFlashLine, sameAnchor, SP_FLASH_EXE,
    SP_READ_UNIT, SP_SCATTER_FILE, SP_STARTUP_EXIT_CODES, preloaderFileName, readScatter, SpFlashError, spFlashXml, spReadProgress, stockScatter,
    type ContentAnchor, type FlashBackend, type SpReadItem, type SpSession,
} from './spflash.js';
import { prepareStock, StockError } from './stock.js';
import { adoptLegacyUnit, currentUnit, isCid, isUnitId, LEGACY_UNIT, migrateFlatLayout, packageDir, readUnit, removeTree, resolveUnit, setCurrentUnit, TMP_DIR, unitDir, writeUnit } from './units.js';
import { verifyPatchedImage, type VerifyReport } from './verify.js';

/**
 * The guided installer's engine. Pure orchestration over FirmwarePlatform.
 *
 * Device-sourced flow (the product path since 2026-10-19; no ROM download), one folder per
 * player under units/<eMMC CID>/ (see ./units.ts); every function takes an optional unitId and
 * otherwise works on the player read last. The steps below are the mtkclient path; on Windows
 * the same steps can run through the person's own SP Flash Tool instead (backend 'spflash',
 * the functions under "SP Flash Tool sessions" below and ./spflash.ts say what differs):
 *   readDeviceSystem          read a window of the player's eMMC over mtkclient → measure where
 *                             the system partition is (two markers) → keep it as this unit's
 *                             restore image → identify the build and the stock launcher → fsck
 *   prepareInstallFromDevice  patch that copy with the player APK → independently verify
 *   planWrite / executeWrite  one mtkclient session: a probe read that names the player (a
 *                             different one aborts it), write the image, read head and tail
 *                             (and optionally the whole image) back
 *   verifyWrite               compare the read-backs with the image
 *
 * Package flow (prepareInstall / planFlash) is kept for the manual Windows kit built from the
 * archive zip; it lives in <firmware>/package/, apart from every player. Nothing here writes to a device except executeWrite, which only ever runs a
 * plan produced by planWrite after the caller has obtained the user's explicit approval.
 */
export const OUT_DIR = 'out';
export const STOCK_DIR = 'stock';
export const DEVICE_DIR = 'device';
export const PATCHED_IMAGE = 'system.studiopocket.img';
export const STOCK_IMAGE = 'system.img';
export const WINDOW_IMAGE = 'window.img';
export const IDENTITY_FILE = 'device-identity.json';
/** Scratch name for the system partition cut out of a read, before it is identified and routed. */
export const READ_IMAGE = 'read.img';
/** Where a read of a player that already runs Studio Pocket goes; never mixed with stock/ or the device reports. */
export const UPGRADE_DIR = 'upgrade';
export const UPGRADE_REPORT_FILE = 'read-report.json';
export const UPGRADE_IMAGE = 'system.img';
export const PROBE_FILE = 'identity-probe.bin';
export const HEAD_FILE = 'verify-head.bin';
export const TAIL_FILE = 'verify-tail.bin';
export const FULL_FILE = 'verify-full.img';
export const SCATTER_FILE = 'MT6582_Android_scatter.txt';
export const REPORT_FILE = 'build-report.json';
export const RECORD_FILE = 'install-record.json';
export const DOWNLOAD_AGENT = 'MTK_AllInOne_DA.bin';
export const FLASH_TOOL_EXE = SP_FLASH_EXE;
/** SP Flash Tool sessions: the three small read-backs of the check that precedes a write. */
export const CHECK_SUPERBLOCK_FILE = 'check-superblock.bin';
export const CHECK_END_FILE = 'check-end.bin';
export const CHECK_ANCHOR_FILE = 'check-anchor.bin';
/** In a unit's device/ while a write through SP Flash Tool has started and has not been verified (see UnfinishedWrite). */
export const UNFINISHED_WRITE_FILE = 'write-unfinished.json';
/** In a unit's folder: originals of other players that share the folder, one folder per image (see keepEarlierOriginal). */
export const ORIGINALS_DIR = 'originals';
/** How many mtkclient log lines a report keeps. */
export const MTK_LOG_KEEP = 200;

export type FlashAction = 'install' | 'restore' | 'upgrade';
export type StockOrigin = 'package' | 'device';

export interface PrepareInputs {
    /** rom_y2.zip or a directory holding system.img + the scatter file. */
    source: string;
    manifest: FirmwareManifest;
    apk: string;
    apkVersion?: string;
    firmwareDir: string;
}

export type PrepareStage = 'verify-stock' | 'copy-stock' | 'patch' | 'verify' | 'done';

export interface PrepareCallbacks {
    log: (line: string) => void;
    stage: (stage: PrepareStage) => void;
    progress: (label: string, bytes: number, total: number) => void;
}

export interface PrepareReport {
    firmwareVersion: string;
    builtAt: string;
    generator: string;
    stock: { origin: StockOrigin; zipSha256?: string; systemSha256: string; scatterSha256?: string; systemImage: string; scatterPath?: string; unitUuid?: string };
    apk: { path: string; sha256: string; sizeBytes: number; version?: string; packageName: string; signerSha256: string };
    output: { path: string; sha256: string; sizeBytes: number; fsckFixExit: number };
    compatibility: string[];
    verification: VerifyReport;
    debugfsScript: string[];
    /** Set for an upgrade: the APK that was installed before. */
    upgradeFrom?: { apkSha256: string };
}

export { InstallerError };

/** The player already runs exactly the APK being installed; nothing was prepared. */
export class UpToDateError extends InstallerError {}

/** A write session was killed during its probe read: a different player answered. Nothing was written. */
export class WrongPlayerError extends InstallerError {
    readonly outcome = 'refused: wrong player';
    constructor(message: string, public readonly expected: string, public readonly connected: string | null) {
        super(message);
    }
}

/**
 * The check before an SP Flash Tool write did not find the expected software on the connected
 * player, and the last write to this unit never finished, so the damage may be that write's.
 * Nothing was written. Planning again with `repairUnfinishedWrite` writes without the check.
 */
export class UnfinishedWriteError extends InstallerError {
    readonly outcome = 'refused: not recognised after an unfinished write';
    constructor(message: string, public readonly unitId: string) {
        super(message);
    }
}

/** A write session was killed because the player never said which it was before a command ran. Nothing was written. */
export class UnconfirmedPlayerError extends InstallerError {
    readonly outcome = 'refused: unconfirmed player';
}

/** The mtkclient in use has no working player identity check (runner code -4). */
export class UncheckedToolError extends InstallerError {
    readonly outcome = 'refused: unchecked tool';
    /**
     * False when the runner flags the -4 as probe-refused (RunResult.probeRefused): the tool failed the
     * capability probe and was never handed the plan, so nothing was written. Without the flag, the line rule
     * is the fallback: false only when the run's last line is the probe-path line (UNCHECKED_TOOL_LINE). Any
     * other last line, including none at all, counts as started (the session ran and was stopped at its first
     * command) and gets the cautious message. This fails safe: on the desktop the last line arrives as a
     * job-log event and the result on another channel, with no ordering guarantee, and a lost line must never
     * tell a parent "nothing was written" after a session that started.
     */
    constructor(message: string, public readonly sessionStarted: boolean) {
        super(message);
    }
}

export async function prepareInstall(p: FirmwarePlatform, inputs: PrepareInputs, cb: PrepareCallbacks): Promise<PrepareReport> {
    const { manifest, firmwareDir } = inputs;
    await migrateFlatLayout(p, firmwareDir);
    const base = packageDir(p, firmwareDir);
    const stockDir = p.join(base, STOCK_DIR);
    const outDir = p.join(base, OUT_DIR);
    await p.mkdirp(stockDir);
    await p.mkdirp(outDir);

    cb.stage('verify-stock');
    const stock = await prepareStock(p, inputs.source, manifest, base, cb.log, (e) => cb.progress({ 'hash-zip': 'Checking the firmware package', extract: 'Unpacking system.img', 'hash-system': 'Checking system.img' }[e.stage], e.bytes, e.total));
    const compatibility = checkCompatibility(manifest, stock.scatter);
    if (compatibility.length) throw new InstallerError(`stock package incompatible: ${compatibility.join('; ')}`);

    // Keep an untouched stock copy inside the firmware dir so Restore never depends on the
    // user still having the zip. When the source was the zip this is already where it was extracted.
    cb.stage('copy-stock');
    const stockImage = p.join(stockDir, STOCK_IMAGE);
    const scatterPath = p.join(stockDir, SCATTER_FILE);
    if (stock.systemImage !== stockImage) {
        cb.log(`keeping a copy of stock system.img in ${stockDir}`);
        const size = (await p.stat(stock.systemImage)).size;
        await p.copyFile(stock.systemImage, stockImage, (bytes, total) => cb.progress('Copying stock system.img for restore', bytes, total || size));
        await p.writeText(scatterPath, await p.readText(stock.scatterPath));
    }

    cb.stage('patch');
    const out = p.join(outDir, PATCHED_IMAGE);
    const patched = await patchSystemImage(p, {
        stockImage, apk: inputs.apk, out, workDir: p.join(firmwareDir, 'work'), log: cb.log,
        onProgress: (e) => cb.progress(e.stage === 'copy' ? 'Copying system.img' : 'Hashing the prepared image', e.bytes, e.total),
    });

    cb.stage('verify');
    const verification = await verifyPatchedImage(p, { image: out, expectedApkSha256: patched.apkSha256, partitionSizeBytes: Number.parseInt(targetPartition(manifest).size, 16), log: cb.log });
    const apkInfo = await p.stat(inputs.apk);
    const report: PrepareReport = {
        firmwareVersion: manifest.firmwareVersion,
        builtAt: new Date().toISOString(),
        generator: 'studio-pocket firmware-tools/0.2.0',
        stock: { origin: 'package', ...(stock.zipSha256 ? { zipSha256: stock.zipSha256 } : {}), systemSha256: stock.systemSha256, scatterSha256: stock.scatterSha256, systemImage: stockImage, scatterPath },
        apk: { path: inputs.apk, sha256: patched.apkSha256, sizeBytes: apkInfo.size, ...(inputs.apkVersion ? { version: inputs.apkVersion } : {}), packageName: patched.apkPackageName, signerSha256: patched.apkSignerSha256 },
        output: { path: out, sha256: patched.outSha256, sizeBytes: patched.outBytes, fsckFixExit: patched.fsckCode },
        compatibility,
        verification,
        debugfsScript: patched.script,
    };
    await p.writeText(p.join(outDir, REPORT_FILE), JSON.stringify(report, null, 2) + '\n');
    cb.stage('done');
    if (!verification.ok) throw new InstallerError(`the prepared image failed verification: ${verification.problems.join('; ')}`);
    return report;
}

/**
 * The unit a loader reads: the given one, else the current one; null when no player has been
 * read yet. Reports name absolute paths, but a unit's files are always where its folder says
 * (a report migrated from the flat layout still names the old place), so the loaders below
 * re-anchor every path to the folder the report was found in.
 */
async function loaderUnit(p: FirmwarePlatform, firmwareDir: string, unitId?: string): Promise<string | null> {
    if (unitId !== undefined) return resolveUnit(p, firmwareDir, unitId);
    // An unreadable current-unit counts as "no player read yet" rather than an error.
    const current = await currentUnit(p, firmwareDir);
    return current && isUnitId(current) ? current : null;
}

async function loadPrepareReportFile(p: FirmwarePlatform, file: string, stockImage: string): Promise<PrepareReport | null> {
    if (!(await p.stat(file)).exists) return null;
    try {
        const report = JSON.parse(await p.readText(file)) as PrepareReport;
        report.output.path = p.join(p.dirname(file), PATCHED_IMAGE);
        report.stock.systemImage = stockImage;
        if (report.stock.scatterPath) report.stock.scatterPath = p.join(p.dirname(stockImage), SCATTER_FILE);
        const out = await p.stat(report.output.path);
        const stock = await p.stat(report.stock.systemImage);
        if (!out.exists || out.size !== report.output.sizeBytes || !stock.exists) return null;
        if (!report.stock.origin) report.stock.origin = 'package';
        return report;
    } catch {
        return null;
    }
}

/** The unit's last install build report, if the images it names still exist with the recorded sizes. */
export async function loadPrepareReport(p: FirmwarePlatform, firmwareDir: string, unitId?: string): Promise<PrepareReport | null> {
    const id = await loaderUnit(p, firmwareDir, unitId);
    if (!id) return null;
    const dir = unitDir(p, firmwareDir, id);
    return loadPrepareReportFile(p, p.join(dir, OUT_DIR, REPORT_FILE), p.join(dir, STOCK_DIR, STOCK_IMAGE));
}

/** The unit's last upgrade build report (upgrade/out/), if its images still exist. */
export async function loadUpgradePrepareReport(p: FirmwarePlatform, firmwareDir: string, unitId?: string): Promise<PrepareReport | null> {
    const id = await loaderUnit(p, firmwareDir, unitId);
    if (!id) return null;
    const dir = p.join(unitDir(p, firmwareDir, id), UPGRADE_DIR);
    return loadPrepareReportFile(p, p.join(dir, OUT_DIR, REPORT_FILE), p.join(dir, UPGRADE_IMAGE));
}

/** The package flow's build report (package/out/), if its images still exist. */
export async function loadPackagePrepareReport(p: FirmwarePlatform, firmwareDir: string): Promise<PrepareReport | null> {
    const base = packageDir(p, firmwareDir);
    return loadPrepareReportFile(p, p.join(base, OUT_DIR, REPORT_FILE), p.join(base, STOCK_DIR, STOCK_IMAGE));
}

// ---------------------------------------------------------------------------------------------
// Device-sourced flow
// ---------------------------------------------------------------------------------------------

export type DeviceReadStage = 'read' | 'measure' | 'extract' | 'identify' | 'fsck' | 'done';

export interface DeviceReadCallbacks {
    log: (line: string) => void;
    stage: (stage: DeviceReadStage) => void;
    progress: (label: string, bytes: number, total: number) => void;
    /** Every mtkclient line, already classified (null when the line carries nothing). */
    mtk?: (progress: MtkProgress | null, line: string) => void;
}

export interface DeviceReadInputs {
    firmwareDir: string;
    /** Every firmware this build can patch; the window is taken from them and the build matched against them. */
    manifests: FirmwareManifest[];
    /** Tests only: the download agent's pin (a local server and a stand-in file). */
    daPin?: DownloadAgentPin;
    /** Tests only: the preloader's pin, for reads through SP Flash Tool. */
    preloaderPin?: DownloadAgentPin;
    /** The tool the player is read through; default mtkclient. 'spflash' is the person's own SP Flash Tool (Windows). */
    backend?: FlashBackend;
}

export interface DeviceReadReport {
    readAt: string;
    state: 'stock';
    /** The folder under units/: the eMMC CID, `sp-…` for a read through SP Flash Tool, or 'legacy' for a read migrated from the flat layout. */
    unitId: string;
    /** The eMMC CID the session printed; null in reports migrated from the flat layout and in reads through SP Flash Tool. */
    emmcCid: string | null;
    /** The tool the read went through; absent in reports from before SP Flash Tool support (mtkclient). */
    backend?: FlashBackend;
    layout: DeviceLayout;
    identity: DeviceIdentity;
    /** This unit's own system partition exactly as read (only checked, never repaired), kept for restore. */
    stockImage: string;
    stockSha256: string;
    stockSizeBytes: number;
    /** e2fsck -fn exit on the raw read; 4 or more: errors the prepared copy's e2fsck -fy repairs. */
    fsckExit: number;
    mtkLog: string[];
}

/** A read of a player that already runs Studio Pocket: the source of an upgrade, never a restore image. */
export interface UpgradeReadReport {
    readAt: string;
    state: 'studiopocket';
    unitId: string;
    emmcCid: string | null;
    backend?: FlashBackend;
    layout: DeviceLayout;
    identity: DeviceIdentity;
    /** The installed system image as read, under the unit's upgrade/. */
    image: string;
    imageSha256: string;
    imageSizeBytes: number;
    installedApkSha256: string;
    fsckExit: number;
    mtkLog: string[];
}

export type AnyDeviceReadReport = DeviceReadReport | UpgradeReadReport;

/** The same class the mtkclient path throws: the desktop already knows how to show it. */
const asInstallerError = (e: unknown): never => {
    throw e instanceof SpFlashError ? new InstallerError(e.message) : e;
};

function lastErrorLine(lines: string[]): string {
    for (let i = lines.length - 1; i >= 0; i--) {
        const parsed = parseMtkLine(lines[i]!);
        if (parsed?.phase === 'error') return parsed.detail ?? lines[i]!;
    }
    return lines.slice(-3).join(' | ') || 'no output';
}

function keepTail(lines: string[]): string[] {
    return lines.length > MTK_LOG_KEEP ? lines.slice(-MTK_LOG_KEEP) : lines;
}

/**
 * mtkclient's script mode splits each line on spaces with no quoting, and the app data
 * directory on macOS has a space in its path. So plans never carry absolute paths: every
 * file is named relative to plan.dir (mtkclient runs with that cwd), and the names below are
 * all space-free by construction.
 */
function relativeToDeviceDir(file: string): string {
    if (/\s/.test(file)) throw new InstallerError(`plan paths must not contain whitespace: ${file}`);
    return file;
}

/** Forgets a unit's upgrade read and prepared upgrade (the player no longer runs that image). */
async function dropUpgradeReports(p: FirmwarePlatform, unitFolder: string): Promise<void> {
    await p.remove(p.join(unitFolder, UPGRADE_DIR, UPGRADE_REPORT_FILE)).catch(() => undefined);
    await p.remove(p.join(unitFolder, UPGRADE_DIR, OUT_DIR, REPORT_FILE)).catch(() => undefined);
}

async function runPlan(p: FirmwarePlatform, plan: MtkPlan, onLine?: (progress: MtkProgress | null, line: string) => void, options?: { expectCid?: string }): Promise<{ result: RunResult; lines: string[]; emmcCid: string | null }> {
    for (const line of plan.lines) {
        if (line.split(' ').length !== 4) throw new InstallerError(`malformed plan line: ${line}`);
    }
    const lines: string[] = [];
    let emmcCid: string | null = null;
    let dramConfigNeeded = false;
    let preloaderFound = false;
    let commandStarted = false;
    const result = await p.runMtk(plan, (line) => {
        lines.push(line);
        emmcCid ??= parseEmmcCid(line);
        if (line.includes(DRAM_CONFIG_LINE)) dramConfigNeeded = true;
        if (line.includes(PRELOADER_DETECTED_LINE)) preloaderFound = true;
        const progress = parseMtkLine(line);
        if (progress?.phase === 'read' || progress?.phase === 'write') commandStarted = true;
        onLine?.(progress, line);
    }, options);
    // The bundles carry no preloader images, so mtkclient cannot answer the agent's DRAM request
    // itself and stops during the agent's upload, before its first command; say why rather than pass
    // on its error line. Not when a preloader was given or mtkclient found one in its own folder
    // (a venv), and never once a command ran: then "nothing was written" might not be true.
    if (dramConfigNeeded && !plan.preloaderFile && !preloaderFound && !commandStarted && result.code !== 0) throw new PreloaderNeededError();
    return { result, lines, emmcCid };
}

/**
 * The read (read-only): reads the window into tmp/read-<id>/ (the player's eMMC id is not known
 * until the session prints it; read folders a killed read left behind are removed first),
 * measures the layout and cuts the system partition out there. Only after identifying it,
 * checking it and hashing it is the player's units/<cid>/ written (unit.json, current-unit) and
 * the image routed: a stock unit's goes to stock/ as its restore copy, exactly as read (with
 * device-identity.json and device-layout.json); a unit that already runs Studio Pocket goes to
 * upgrade/ with its own report and nothing else is touched. A refused read leaves no unit and
 * never leaves a half-replaced restore copy.
 * Throws InstallerError (with the last mtkclient error line) when the device could not be
 * read, when the session printed no eMMC id, when the end marker is missing, or when the
 * content is not a firmware this tool knows.
 */
export async function readDeviceSystem(p: FirmwarePlatform, inputs: DeviceReadInputs, cb: DeviceReadCallbacks): Promise<AnyDeviceReadReport> {
    const { firmwareDir, manifests } = inputs;
    const backend = inputs.backend ?? 'mtkclient';
    if (!manifests.length) throw new InstallerError('no firmware manifests to identify the player against');
    const windows = manifests.map(backend === 'spflash' ? spFlashWindowForManifest : windowForManifest);
    const window = windows[0]!;
    if (windows.some((w) => w.start !== window.start || w.length !== window.length)) {
        throw new InstallerError('the firmware manifests disagree about the read window');
    }
    if (backend === 'spflash' && new Set(manifests.map((m) => `${m.platform.soc} ${targetPartition(m).physicalStart} ${targetPartition(m).size} ${m.linearAddressOffset}`.toLowerCase())).size !== 1) {
        throw new InstallerError('the firmware manifests disagree about the chip or the system partition');
    }
    await migrateFlatLayout(p, firmwareDir);
    await removeStaleReads(p, firmwareDir);
    const source: ReadSource = backend === 'spflash'
        ? { backend, tool: await requireSpFlash(p), manifest: manifests[0]!, preloaderFile: await spPreloader(p, firmwareDir, manifests[0]!, cb.log, inputs.preloaderPin) }
        : { backend, mtkFiles: await sessionFiles(p, firmwareDir, cb.log, inputs.daPin) };
    const tmp = p.join(firmwareDir, TMP_DIR, `read-${p.uniqueId()}`);
    await p.mkdirp(tmp);
    try {
        return await readIntoUnit(p, firmwareDir, manifests, window, tmp, source, cb);
    } finally {
        await removeTree(p, tmp).catch(() => undefined);
    }
}

/** Read folders left by a read that never finished (the app quit mid-read); other tmp/ files are not ours. */
async function removeStaleReads(p: FirmwarePlatform, firmwareDir: string): Promise<void> {
    const tmpRoot = p.join(firmwareDir, TMP_DIR);
    if (!(await p.stat(tmpRoot)).exists) return;
    for (const entry of await p.readdir(tmpRoot)) {
        if (entry.isDir && entry.name.startsWith('read-')) await removeTree(p, p.join(tmpRoot, entry.name)).catch(() => undefined);
    }
}

/** The files every mtkclient session is given by path: the download agent (fetched on first use) and the preloader override. */
async function sessionFiles(p: FirmwarePlatform, firmwareDir: string, log: (line: string) => void, pin?: DownloadAgentPin): Promise<Pick<MtkPlan, 'daFile' | 'preloaderFile'>> {
    const daFile = await ensureDownloadAgent(p, firmwareDir, log, pin ? { pin } : {});
    const preloaderFile = await preloaderOverride(p);
    return { daFile, ...(preloaderFile ? { preloaderFile } : {}) };
}

/** What a read goes through: mtkclient with its session files, or the person's SP Flash Tool. */
type ReadSource =
    | { backend: 'mtkclient'; mtkFiles: Pick<MtkPlan, 'daFile' | 'preloaderFile'> }
    | { backend: 'spflash'; tool: SpFlashTool; manifest: FirmwareManifest; preloaderFile?: string | undefined };

async function readIntoUnit(p: FirmwarePlatform, firmwareDir: string, manifests: FirmwareManifest[], window: ReadWindow, tmp: string, source: ReadSource, cb: DeviceReadCallbacks): Promise<AnyDeviceReadReport> {
    const tmpWindow = p.join(tmp, WINDOW_IMAGE);
    const backend = source.backend;
    cb.stage('read');
    const onLine = (progress: MtkProgress | null, line: string) => {
        if (progress?.phase === 'read' && progress.percent !== null) cb.progress('Reading the player', progress.percent, 100);
        cb.mtk?.(progress, line);
    };
    let lines: string[];
    let emmcCid: string | null = null;
    if (source.backend === 'spflash') {
        cb.log(`reading 0x${window.length.toString(16)} bytes from 0x${window.start.toString(16)} through SP Flash Tool (the partition table's ANDROID address, the partition, and some room after it)`);
        const session = await runSpRead(p, source.tool, source.manifest, tmp, [{ start: window.start, length: window.length, file: tmpWindow }], onLine, cb.log, source.preloaderFile);
        lines = session.lines;
        const windowStat = await p.stat(tmpWindow);
        if (!session.completed || !windowStat.exists || windowStat.size < window.length) {
            throw new InstallerError(`could not read the player (SP Flash Tool exit ${session.result.code}): ${lastSpFlashError(lines)}`);
        }
    } else {
        cb.log(`reading 0x${window.length.toString(16)} bytes from 0x${window.start.toString(16)} (the scatter's ANDROID address minus the boot-region offset, up to its CACHE address)`);
        const run = await runPlan(p, { id: 'read-window', dir: tmp, lines: readWindowPlan(window.start, window.length, relativeToDeviceDir(WINDOW_IMAGE)), ...source.mtkFiles }, onLine);
        lines = run.lines;
        emmcCid = run.emmcCid;
        const windowStat = await p.stat(tmpWindow);
        if (run.result.code !== 0 || !windowStat.exists || windowStat.size < window.length) {
            throw new InstallerError(`could not read the player (mtkclient exit ${run.result.code}): ${lastErrorLine(lines)}`);
        }
        if (!emmcCid) throw new InstallerError('could not identify the player (no eMMC id in the session); try again');
    }

    cb.stage('measure');
    let layout: DeviceLayout;
    if (source.backend === 'spflash') {
        // The window starts before the table's address and other ext4 partitions may lie in it, so
        // only a filesystem of the partition's size counts, as far in as the window leaves room for it.
        const table = targetPartition(source.manifest);
        const tableStart = Number.parseInt(table.physicalStart, 16);
        const most = Number.parseInt(source.manifest.linearAddressOffset, 16);
        try {
            layout = await measureLayout(p, tmpWindow, window.start, { fsBytes: Number.parseInt(table.size, 16), maxScan: tableStart - window.start + most + 0x100000 });
        } catch (e) {
            if (!(e instanceof LayoutError)) throw e;
            throw new InstallerError(`SP Flash Tool read the player, but the system partition was not found between 0x${window.start.toString(16)} and 0x${(tableStart + most).toString(16)}, around where the partition table puts it (0x${tableStart.toString(16)}). Nothing was changed; please report this.`);
        }
        layout.addressSpace = 'spflash-user';
        layout.addressShift = layout.android.start - tableStart;
        layout.method = 'read-only SP Flash Tool read-back (region EMMC_USER); addresses are the tool\'s read-back addresses, which for a kept layout are the scatter\'s linear_start_addr (a real Y2) or physical_start_addr; end marker = next partition superblock';
        cb.log(layout.addressShift === 0
            ? 'SP Flash Tool reads this player at the partition table’s own addresses'
            : layout.addressShift === most
            ? `SP Flash Tool reads this player at the scatter’s linear addresses (0x${most.toString(16)} after the partition table’s)`
            : `SP Flash Tool found the system partition 0x${Math.abs(layout.addressShift).toString(16)} bytes ${layout.addressShift > 0 ? 'after' : 'before'} the partition table’s address`);
    } else {
        layout = await measureLayout(p, tmpWindow, window.start);
    }
    cb.log(`system partition at ${layout.hex.androidStart} + ${layout.hex.androidSize} (ends ${layout.hex.androidEnd}); end marker ${layout.endMarker ? `present (${layout.endMarker.size} B partition follows)` : 'MISSING'}`);
    if (!layout.trustedForWrite) {
        throw new InstallerError(`the partition after the system filesystem does not start where it should (${layout.hex.androidEnd}); this layout cannot be written safely`);
    }

    const readImage = p.join(tmp, READ_IMAGE);
    cb.stage('extract');
    await p.copyRange(tmpWindow, layout.android.start - window.start, layout.android.size, readImage, (bytes, total) => cb.progress('Copying the player’s system image out of the read', bytes, total));
    await p.remove(tmpWindow).catch(() => undefined);

    cb.stage('identify');
    const identity = await identifyDeviceImage(p, readImage, manifests);
    cb.log(`build ${identity.build || '?'} (${identity.displayId || '?'}${identity.fmRadio ? ', FM radio' : ''}), filesystem ${identity.fsUuid}`);
    const installed = identity.installedStudioPocket;
    // Only a confirmed installed APK (dumped and hashed) makes the "already runs" problem non-blocking;
    // if the dump failed, the image is neither stock nor a usable upgrade source.
    const blocking = identity.problems.filter((problem) => !(installed && problem.startsWith(ALREADY_RUNS_STUDIO_POCKET)));
    if (!identity.manifest || blocking.length) {
        await p.remove(readImage).catch(() => undefined);
        throw new InstallerError(`the player’s software is not one this tool can modify: ${blocking.join('; ') || 'unknown build'}`);
    }
    if (installed) cb.log(`Studio Pocket is installed (${installed.sha256.slice(0, 16)}…): this read is the source of an upgrade; the kept original is not touched`);

    // SP Flash Tool writes by the player's partition table, so a read through it is only kept when
    // the system partition fills the table's partition; and since the tool reports no eMMC id, the
    // player is filed by what its software is (the content anchor, ./spflash.ts).
    let anchor: ContentAnchor | undefined;
    if (backend === 'spflash') {
        const problems = spFlashLayoutProblems(layout, identity.manifest);
        if (problems.length) {
            await p.remove(readImage).catch(() => undefined);
            throw new InstallerError(`this player cannot be set up through SP Flash Tool: ${problems.join('; ')}. Nothing was changed; please report these numbers.`);
        }
        anchor = await locateAnchor(p, readImage).catch(asInstallerError);
    }

    // Check only: the kept copy stays exactly what was read. The prepared copy is repaired (patch.ts).
    cb.stage('fsck');
    const fsck = await e2fsck(p, readImage, 'check');
    cb.log(`e2fsck -fn on the read image: exit ${fsck.code}`);
    if (fsck.code >= 4) cb.log('the player’s system had filesystem errors; the copy kept is exact, the installed image will be repaired');
    const sizeBytes = (await p.stat(readImage)).size;
    const sha256 = await p.sha256File(readImage, (bytes) => cb.progress('Fingerprinting the read image', bytes, sizeBytes));
    const readAt = new Date().toISOString();

    // Only a read that is about to be kept files a unit: a refused read leaves none behind.
    // A read never adopts the legacy unit: the shared ext4 UUID is not evidence of the player.
    const unitId = anchor ? await contentUnitId(p, anchor, layout.android.blocks) : emmcCid!;
    const dir = unitDir(p, firmwareDir, unitId);
    const deviceDir = p.join(dir, DEVICE_DIR);
    await p.mkdirp(deviceDir);
    // Scratch files an interrupted read of an earlier version may have left in the unit.
    await p.remove(p.join(deviceDir, WINDOW_IMAGE)).catch(() => undefined);
    await p.remove(p.join(deviceDir, READ_IMAGE)).catch(() => undefined);
    const known = await readUnit(p, firmwareDir, unitId);
    cb.log(anchor
        ? `software …${cidTail(unitId)}: ${known ? 'read before on this computer' : 'first read on this computer'} (SP Flash Tool does not report the chip’s own id, so this names the player’s software, not the player: every player with the same factory software is filed here)`
        : `player …${cidTail(unitId)}: ${known ? 'read before on this computer' : 'first read on this computer'}`);
    await writeUnit(p, firmwareDir, {
        unitId, emmcCid, fsUuid: layout.android.uuid, firmwareVersion: identity.manifest.firmwareVersion, firstSeen: known?.firstSeen ?? readAt, lastSeen: readAt, installed: Boolean(installed),
        backend, ...(anchor ? { anchor } : {}),
    });
    await setCurrentUnit(p, firmwareDir, unitId);

    if (installed) {
        const upgradeDir = p.join(dir, UPGRADE_DIR);
        await p.mkdirp(upgradeDir);
        const image = p.join(upgradeDir, UPGRADE_IMAGE);
        await p.rename(readImage, image);
        const report: UpgradeReadReport = { readAt, state: 'studiopocket', unitId, emmcCid, backend, layout, identity, image, imageSha256: sha256, imageSizeBytes: sizeBytes, installedApkSha256: installed.sha256, fsckExit: fsck.code, mtkLog: keepTail(lines) };
        await p.writeText(p.join(upgradeDir, UPGRADE_REPORT_FILE), JSON.stringify(report, null, 2) + '\n');
        cb.stage('done');
        return report;
    }

    // A stock read supersedes any earlier upgrade read of this unit: its prepared image must
    // never be written over the original that is on the player now.
    await dropUpgradeReports(p, dir);
    const stockDir = p.join(dir, STOCK_DIR);
    await p.mkdirp(stockDir);
    const stockImage = p.join(stockDir, STOCK_IMAGE);
    if (anchor) await keepEarlierOriginal(p, dir, sha256, cb.log);
    await p.rename(readImage, stockImage);
    const report: DeviceReadReport = { readAt, state: 'stock', unitId, emmcCid, backend, layout, identity, stockImage, stockSha256: sha256, stockSizeBytes: sizeBytes, fsckExit: fsck.code, mtkLog: keepTail(lines) };
    await writeLayout(p, deviceDir, layout);
    await p.writeText(p.join(deviceDir, IDENTITY_FILE), JSON.stringify(report, null, 2) + '\n');
    cb.stage('done');
    return report;
}

/**
 * A folder named after software (`sp-…`) is shared by every player with that factory software, and
 * their system images need not be the same byte for byte. So before a new original replaces the
 * one kept there, an original with other contents is moved to originals/<first 16 of its
 * SHA-256>/ with its read report: no original is ever overwritten. Restore uses the one read
 * last (stock/); the others stay on disk for a person to put back by hand. An archived copy of
 * the image that is arriving is dropped, so there is one folder per distinct image.
 */
async function keepEarlierOriginal(p: FirmwarePlatform, unitFolder: string, arrivingSha256: string, log: (line: string) => void): Promise<void> {
    const stockImage = p.join(unitFolder, STOCK_DIR, STOCK_IMAGE);
    const originals = p.join(unitFolder, ORIGINALS_DIR);
    const arriving = p.join(originals, arrivingSha256.slice(0, 16));
    if ((await p.stat(arriving)).exists) await removeTree(p, arriving).catch(() => undefined);
    if (!(await p.stat(stockImage)).exists) return;
    const reportFile = p.join(unitFolder, DEVICE_DIR, IDENTITY_FILE);
    const earlier = (await p.stat(reportFile)).exists ? await p.readText(reportFile).then((text) => JSON.parse(text) as DeviceReadReport).catch(() => null) : null;
    const earlierSha256 = await p.sha256File(stockImage);
    if (earlierSha256 === arrivingSha256) return;
    const keep = p.join(originals, earlierSha256.slice(0, 16));
    await p.mkdirp(keep);
    await p.rename(stockImage, p.join(keep, STOCK_IMAGE));
    if (earlier && earlier.stockSha256 === earlierSha256) await p.writeText(p.join(keep, IDENTITY_FILE), JSON.stringify(earlier, null, 2) + '\n');
    log(`another original with the same factory software but other contents (${earlierSha256.slice(0, 16)}…) was already kept here: it came from a different player, or from this one in another state. It stays in ${ORIGINALS_DIR}/${earlierSha256.slice(0, 16)}/; Restore uses the one read now`);
}

/** What a unit's device/ says about a write through SP Flash Tool that started and was never verified; null when there is none. */
export interface UnfinishedWrite { at: string; action: FlashAction; imageSha256: string }

export async function loadUnfinishedWrite(p: FirmwarePlatform, firmwareDir: string, unitId: string): Promise<UnfinishedWrite | null> {
    const file = p.join(unitDir(p, firmwareDir, unitId), DEVICE_DIR, UNFINISHED_WRITE_FILE);
    if (!(await p.stat(file)).exists) return null;
    try {
        const parsed = JSON.parse(await p.readText(file)) as UnfinishedWrite;
        return typeof parsed.at === 'string' ? parsed : { at: '', action: 'install', imageSha256: '' };
    } catch {
        // The file is there: a write started. What it says matters less than that.
        return { at: '', action: 'install', imageSha256: '' };
    }
}

/** The unit's last stock read, if its kept copy still exists at the recorded size. */
export async function loadDeviceReadReport(p: FirmwarePlatform, firmwareDir: string, unitId?: string): Promise<DeviceReadReport | null> {
    const id = await loaderUnit(p, firmwareDir, unitId);
    if (!id) return null;
    const dir = unitDir(p, firmwareDir, id);
    const file = p.join(dir, DEVICE_DIR, IDENTITY_FILE);
    if (!(await p.stat(file)).exists) return null;
    try {
        const report = JSON.parse(await p.readText(file)) as DeviceReadReport;
        // Reports written before 2026-10-20 have no state; they were all stock reads.
        if ((report.state as string | undefined) !== undefined && report.state !== 'stock') return null;
        report.state = 'stock';
        report.unitId = id;
        report.emmcCid ??= null;
        report.stockImage = p.join(dir, STOCK_DIR, STOCK_IMAGE);
        const stock = await p.stat(report.stockImage);
        if (!stock.exists || stock.size !== report.stockSizeBytes || !report.layout?.trustedForWrite) return null;
        return report;
    } catch {
        return null;
    }
}

/** The unit's last read while it ran Studio Pocket, if its image still exists at the recorded size. */
export async function loadUpgradeReadReport(p: FirmwarePlatform, firmwareDir: string, unitId?: string): Promise<UpgradeReadReport | null> {
    const id = await loaderUnit(p, firmwareDir, unitId);
    if (!id) return null;
    const dir = p.join(unitDir(p, firmwareDir, id), UPGRADE_DIR);
    const file = p.join(dir, UPGRADE_REPORT_FILE);
    if (!(await p.stat(file)).exists) return null;
    try {
        const report = JSON.parse(await p.readText(file)) as UpgradeReadReport;
        if (report.state !== 'studiopocket') return null;
        report.unitId = id;
        report.emmcCid ??= null;
        report.image = p.join(dir, UPGRADE_IMAGE);
        const image = await p.stat(report.image);
        if (!image.exists || image.size !== report.imageSizeBytes || !report.layout?.trustedForWrite) return null;
        return report;
    } catch {
        return null;
    }
}

/**
 * Whether the stock copy kept on this computer belongs to the player that was read for an
 * upgrade. The debugfs patch keeps the ext4 UUID, so an installed unit carries the UUID of
 * its own stock filesystem; start and size must match too.
 */
export function restoreAvailableFor(stock: DeviceReadReport | null, upgrade: UpgradeReadReport): boolean {
    if (!stock) return false;
    const a = stock.layout.android;
    const b = upgrade.layout.android;
    return a.uuid === b.uuid && a.start === b.start && a.size === b.size;
}

export interface PrepareFromDeviceInputs {
    firmwareDir: string;
    /** The player to prepare for; default: the one read last. */
    unitId?: string;
    apk: string;
    apkVersion?: string;
    /** Upgrade only: accept an APK signed with a different key than the installed one (CLI --allow-new-signer; the desktop never sets it). */
    allowNewSigner?: boolean;
}

/** Why an upgrade signed with another key is refused: Android would not install it over the old one's data. */
export const NEW_SIGNER_REFUSAL = 'The new Studio Pocket is signed with a different key than the one on the player. Restore the player to its original software first, then set it up again.';
/** Why an upgrade is refused when the installed APK's signer cannot be read: the key check cannot be made. */
export const UNREADABLE_SIGNER_REFUSAL = 'The signing key of the Studio Pocket already on the player could not be read, so the upgrade cannot be checked. Restore the player to its original software first, then set it up again, or run with --allow-new-signer from the command line.';

/** Inspects the replacement APK (./apk.ts) and refuses it before anything is copied or patched. */
async function checkReplacementApk(p: FirmwarePlatform, apk: string): Promise<{ packageName: string; signerSha256: string }> {
    if (!(await p.stat(apk)).exists) throw new InstallerError(`the APK is missing: ${apk}`);
    const verdict = acceptApk(await inspectApkFile(p, apk));
    if (!verdict.ok) throw new InstallerError(verdict.refusal);
    return verdict;
}

/** The signer of the StudioPocket.apk inside a read image, dumped into `workDir` and removed again. */
async function installedApkSigner(p: FirmwarePlatform, image: string, workDir: string): Promise<string | null> {
    await p.mkdirp(workDir);
    const dumped = p.join(workDir, `installed-${p.uniqueId()}.apk`);
    try {
        await debugfsQuery(p, image, `dump ${TARGET_APK} ${quoteHostPath(dumped)}`);
        if (!(await p.stat(dumped)).exists) throw new InstallerError(`could not read ${TARGET_APK} back from the read image; read the player again`);
        return (await inspectApkFile(p, dumped)).signerSha256;
    } finally {
        await p.remove(dumped).catch(() => undefined);
    }
}

/** Patches the unit's own system image (from readDeviceSystem) and verifies the result. */
export async function prepareInstallFromDevice(p: FirmwarePlatform, inputs: PrepareFromDeviceInputs, cb: PrepareCallbacks): Promise<PrepareReport> {
    const { firmwareDir } = inputs;
    await migrateFlatLayout(p, firmwareDir);
    const unitId = await resolveUnit(p, firmwareDir, inputs.unitId);
    const read = await loadDeviceReadReport(p, firmwareDir, unitId);
    if (!read) throw new InstallerError('the player has not been read on this computer yet; read it first');
    const manifest = read.identity.manifest;
    if (!manifest) throw new InstallerError('the kept image was not identified as a known firmware');
    const apk = await checkReplacementApk(p, inputs.apk);
    cb.log(`APK ${apk.packageName}, signer ${apk.signerSha256.slice(0, 16)}…`);
    const outDir = p.join(unitDir(p, firmwareDir, unitId), OUT_DIR);
    await p.mkdirp(outDir);

    cb.stage('verify-stock');
    cb.log(`checking the kept copy of the player’s system image (${read.stockSha256.slice(0, 16)}…)`);
    const stockSha256 = await p.sha256File(read.stockImage, (bytes) => cb.progress('Checking the kept copy', bytes, read.stockSizeBytes));
    if (stockSha256 !== read.stockSha256) throw new InstallerError('the kept copy of the player’s system image has changed since it was read; read the player again');

    cb.stage('patch');
    const out = p.join(outDir, PATCHED_IMAGE);
    const patched = await patchSystemImage(p, {
        stockImage: read.stockImage, apk: inputs.apk, out, workDir: p.join(firmwareDir, 'work'), log: cb.log,
        onProgress: (e) => cb.progress(e.stage === 'copy' ? 'Copying the system image' : 'Hashing the prepared image', e.bytes, e.total),
    });

    cb.stage('verify');
    const verification = await verifyPatchedImage(p, { image: out, expectedApkSha256: patched.apkSha256, partitionSizeBytes: read.layout.android.size, log: cb.log });
    const apkInfo = await p.stat(inputs.apk);
    const report: PrepareReport = {
        firmwareVersion: manifest.firmwareVersion,
        builtAt: new Date().toISOString(),
        generator: 'studio-pocket firmware-tools/0.2.0',
        stock: { origin: 'device', systemSha256: stockSha256, systemImage: read.stockImage, unitUuid: read.layout.android.uuid },
        apk: { path: inputs.apk, sha256: patched.apkSha256, sizeBytes: apkInfo.size, ...(inputs.apkVersion ? { version: inputs.apkVersion } : {}), packageName: patched.apkPackageName, signerSha256: patched.apkSignerSha256 },
        output: { path: out, sha256: patched.outSha256, sizeBytes: patched.outBytes, fsckFixExit: patched.fsckCode },
        compatibility: [],
        verification,
        debugfsScript: patched.script,
    };
    await p.writeText(p.join(outDir, REPORT_FILE), JSON.stringify(report, null, 2) + '\n');
    cb.stage('done');
    if (!verification.ok) throw new InstallerError(`the prepared image failed verification: ${verification.problems.join('; ')}`);
    return report;
}

/**
 * Replaces the installed StudioPocket.apk in the image read from the player (readDeviceSystem with
 * state 'studiopocket') and verifies the result. Throws UpToDateError before touching anything when
 * the player already runs this APK.
 */
export async function prepareUpgradeFromDevice(p: FirmwarePlatform, inputs: PrepareFromDeviceInputs, cb: PrepareCallbacks): Promise<PrepareReport> {
    const { firmwareDir } = inputs;
    await migrateFlatLayout(p, firmwareDir);
    const unitId = await resolveUnit(p, firmwareDir, inputs.unitId);
    const read = await loadUpgradeReadReport(p, firmwareDir, unitId);
    if (!read) throw new InstallerError('the player has not been read on this computer yet; read it first');
    const manifest = read.identity.manifest;
    if (!manifest) throw new InstallerError('the read image was not identified as a known firmware');
    const apk = await checkReplacementApk(p, inputs.apk);
    cb.log(`APK ${apk.packageName}, signer ${apk.signerSha256.slice(0, 16)}…`);

    cb.stage('verify-stock');
    const apkSha256 = await p.sha256File(inputs.apk);
    if (apkSha256 === read.installedApkSha256) throw new UpToDateError('this player already runs this version of Studio Pocket; there is nothing to upgrade');
    cb.log(`checking the read image (${read.imageSha256.slice(0, 16)}…)`);
    const imageSha256 = await p.sha256File(read.image, (bytes) => cb.progress('Checking the read image', bytes, read.imageSizeBytes));
    if (imageSha256 !== read.imageSha256) throw new InstallerError('the read image has changed since it was read; read the player again');
    const workDir = p.join(firmwareDir, 'work');
    if (inputs.allowNewSigner) {
        cb.log('signer check skipped: a new signing key is allowed');
    } else {
        const installedSigner = await installedApkSigner(p, read.image, workDir);
        if (installedSigner === null) throw new InstallerError(UNREADABLE_SIGNER_REFUSAL);
        if (installedSigner !== apk.signerSha256) throw new InstallerError(NEW_SIGNER_REFUSAL);
    }

    const outDir = p.join(unitDir(p, firmwareDir, unitId), UPGRADE_DIR, OUT_DIR);
    await p.mkdirp(outDir);
    cb.stage('patch');
    const out = p.join(outDir, PATCHED_IMAGE);
    const patched = await patchSystemImage(p, {
        stockImage: read.image, apk: inputs.apk, out, workDir, log: cb.log, mode: 'upgrade',
        onProgress: (e) => cb.progress(e.stage === 'copy' ? 'Copying the system image' : 'Hashing the prepared image', e.bytes, e.total),
    });

    cb.stage('verify');
    const verification = await verifyPatchedImage(p, { image: out, expectedApkSha256: patched.apkSha256, partitionSizeBytes: read.layout.android.size, log: cb.log });
    const apkInfo = await p.stat(inputs.apk);
    const report: PrepareReport = {
        firmwareVersion: manifest.firmwareVersion,
        builtAt: new Date().toISOString(),
        generator: 'studio-pocket firmware-tools/0.2.0',
        stock: { origin: 'device', systemSha256: imageSha256, systemImage: read.image, unitUuid: read.layout.android.uuid },
        apk: { path: inputs.apk, sha256: patched.apkSha256, sizeBytes: apkInfo.size, ...(inputs.apkVersion ? { version: inputs.apkVersion } : {}), packageName: patched.apkPackageName, signerSha256: patched.apkSignerSha256 },
        output: { path: out, sha256: patched.outSha256, sizeBytes: patched.outBytes, fsckFixExit: patched.fsckCode },
        compatibility: [],
        verification,
        debugfsScript: patched.script,
        upgradeFrom: { apkSha256: read.installedApkSha256 },
    };
    await p.writeText(p.join(outDir, REPORT_FILE), JSON.stringify(report, null, 2) + '\n');
    cb.stage('done');
    if (!verification.ok) throw new InstallerError(`the prepared image failed verification: ${verification.problems.join('; ')}`);
    return report;
}

export interface WriteInputs {
    firmwareDir: string;
    action: FlashAction;
    /** The player to write; default: the one read last. */
    unitId?: string;
    /** 'edges' (default) reads the first and last MiB back; 'full' also reads the whole image back. */
    verify?: 'edges' | 'full';
    /**
     * Players read through SP Flash Tool only: leave out the session that checks the connected player
     * carries this software before the write, whatever the unit's history. Command line only.
     */
    skipPlayerCheck?: boolean;
    /**
     * Players read through SP Flash Tool only: leave that session out because the last write to this
     * unit never finished (UnfinishedWriteError said so), which can leave the system partition
     * unrecognisable. Refused unless the unit records such a write. The caller must have had a person
     * confirm that the connected player is the one that was being written.
     */
    repairUnfinishedWrite?: boolean;
    /** Tests only: the preloader's pin, for writes through SP Flash Tool. */
    preloaderPin?: DownloadAgentPin;
}

/** SP Flash Tool writes: the two sessions and what the first one compares. */
export interface SpFlashWrite {
    /** The check that runs first (null when the caller chose to skip it): three small read-backs, nothing written. */
    check: SpFlashPlan | null;
    /** Download Only by `scatterFile`, then the read-backs that verify it. */
    write: SpFlashPlan;
    /** The scatter written beside the image: the player's own table with ANDROID as the only downloadable partition. */
    scatterFile: string;
    /** That scatter's text. It is what `scatterFile` must hold whenever the write session runs. */
    scatterText?: string;
    /**
     * The check session's own scatter, when a preloader is known for this player: the same table
     * with the preloader named as well, so the tool can take the player's memory settings from it
     * (readScatter). `scatterFile` holds this text only while the check session runs, with
     * `preloaderFile` copied beside it as `preloaderName`; both are undone before the write.
     */
    checkScatterText?: string;
    preloaderFile?: string;
    preloaderName?: string;
    anchor: ContentAnchor;
    superblockFile: string;
    endFile: string;
    anchorFile: string;
    /** The lengths of each session's read-backs, in order, for one progress figure per session. */
    checkLengths: number[];
    writeLengths: number[];
}

export interface WriteArtifacts {
    action: FlashAction;
    imagePath: string;
    imageSha256: string;
    imageSizeBytes: number;
    layout: DeviceLayout;
    unitUuid: string;
    firmwareVersion: string;
    /** The mtkclient session. For an SP Flash Tool write it has no lines: the sessions are in `spFlash`. */
    plan: MtkPlan;
    /** The tool the write goes through; absent in artifacts from before SP Flash Tool support (mtkclient). */
    backend?: FlashBackend;
    spFlash?: SpFlashWrite;
    firmwareDir: string;
    /** The unit written: an eMMC CID, an SP Flash Tool content id, or 'legacy'. */
    unitId: string;
    /** The eMMC CID the session must report before anything is written; null for the legacy unit. */
    expectCid: string | null;
    verify: 'edges' | 'full';
    probeFile: string;
    headFile: string;
    tailFile: string;
    /** The whole-image read-back, when verify is 'full'. */
    fullFile?: string;
    checklist: string[];
}

interface WriteSource {
    layout: DeviceLayout;
    imagePath: string;
    expectedSha256: string;
    firmwareVersion: string;
    /** The firmware the read identified; SP Flash Tool writes take the partition table from it. */
    manifest: FirmwareManifest | null;
    /** Folder of the image relative to the unit's folder, '/'-separated, space-free. */
    folder: string;
}

async function writeSource(p: FirmwarePlatform, inputs: WriteInputs, unitId: string): Promise<WriteSource> {
    if (inputs.action === 'upgrade') {
        const read = await loadUpgradeReadReport(p, inputs.firmwareDir, unitId);
        if (!read) throw new InstallerError('the player has not been read on this computer yet; read it first');
        const report = await loadUpgradePrepareReport(p, inputs.firmwareDir, unitId);
        if (!report) throw new InstallerError('no prepared upgrade found; prepare it first');
        if (report.stock.systemSha256 !== read.imageSha256) throw new InstallerError('the prepared upgrade was not made from the last read of this player; prepare it again');
        if (!report.verification.ok) throw new InstallerError('the prepared upgrade failed verification; prepare it again');
        return { layout: read.layout, imagePath: report.output.path, expectedSha256: report.output.sha256, firmwareVersion: report.firmwareVersion, manifest: read.identity.manifest, folder: `${UPGRADE_DIR}/${OUT_DIR}` };
    }
    const read = await loadDeviceReadReport(p, inputs.firmwareDir, unitId);
    if (!read) throw new InstallerError('the player has not been read on this computer yet; read it first');
    if (inputs.action === 'install') {
        const report = await loadPrepareReport(p, inputs.firmwareDir, unitId);
        if (!report) throw new InstallerError('no prepared image found; prepare it first');
        if (report.stock.origin !== 'device' || report.stock.systemSha256 !== read.stockSha256) {
            throw new InstallerError('the prepared image was not made from this player’s own system image; prepare it again');
        }
        if (!report.verification.ok) throw new InstallerError('the prepared image failed verification; prepare it again');
        return { layout: read.layout, imagePath: report.output.path, expectedSha256: report.output.sha256, firmwareVersion: report.firmwareVersion, manifest: read.identity.manifest, folder: OUT_DIR };
    }
    // Restore never reads the player. If the unit's newest read was a different filesystem
    // running Studio Pocket, the kept original belongs to another unit (and its offsets may differ).
    const upgradeRead = await loadUpgradeReadReport(p, inputs.firmwareDir, unitId);
    if (upgradeRead && upgradeRead.readAt > read.readAt && !restoreAvailableFor(read, upgradeRead)) {
        // The eMMC id's tail names each player; when it does not tell the two reads apart (same chip, or
        // an original read before per-player folders), the filesystem UUID's start does.
        const tellApart = read.emmcCid !== null && upgradeRead.emmcCid !== null && read.emmcCid !== upgradeRead.emmcCid;
        const tail = (r: { emmcCid: string | null; layout: DeviceLayout }) => (tellApart && r.emmcCid ? cidTail(r.emmcCid) : r.layout.android.uuid.slice(0, 8));
        throw new InstallerError(`the player read last (player …${tail(upgradeRead)}) is not the one this original belongs to (player …${tail(read)}); choose that player's folder or read this one first`);
    }
    return { layout: read.layout, imagePath: read.stockImage, expectedSha256: read.stockSha256, firmwareVersion: read.identity.manifest?.firmwareVersion ?? 'unknown', manifest: read.identity.manifest, folder: STOCK_DIR };
}

const WRITE_WHAT: Record<FlashAction, string> = {
    install: 'the Studio Pocket image',
    upgrade: 'the upgraded Studio Pocket image',
    restore: 'the player’s own original system image',
};

/**
 * Builds the one mtkclient session that writes the image and reads head and tail back. The
 * image is re-hashed so a plan can never name an image that changed since it was verified,
 * and it must fit the partition measured on the unit it came from.
 */
export async function planWrite(p: FirmwarePlatform, inputs: WriteInputs, log: (line: string) => void = () => undefined): Promise<WriteArtifacts> {
    await migrateFlatLayout(p, inputs.firmwareDir);
    const unitId = await resolveUnit(p, inputs.firmwareDir, inputs.unitId);
    const src = await writeSource(p, inputs, unitId);
    const { layout, imagePath } = src;
    log(`checking ${p.basename(imagePath)}`);
    const imageSha256 = await p.sha256File(imagePath);
    if (imageSha256 !== src.expectedSha256) throw new InstallerError(`${p.basename(imagePath)} has changed since it was verified (hash mismatch)`);
    const imageSizeBytes = (await p.stat(imagePath)).size;
    if (imageSizeBytes > layout.android.size) throw new InstallerError(`${p.basename(imagePath)} (${imageSizeBytes} B) is larger than the partition (${layout.android.size} B)`);
    if (!layout.trustedForWrite) throw new InstallerError('the measured layout is not trusted for a write');
    // The unit says which tool it belongs to, and its layout must be in that tool's addresses:
    // the same bytes sit at different addresses in the other one.
    const backend: FlashBackend = isContentUnit(unitId) ? 'spflash' : 'mtkclient';
    if (addressSpaceOf(layout) !== (backend === 'spflash' ? 'spflash-user' : 'mtkclient-linear')) {
        throw new InstallerError('the measured layout belongs to the other flashing tool; read the player again');
    }
    if (backend === 'spflash') return planSpWrite(p, inputs, unitId, src, imageSha256, imageSizeBytes);
    const mtkFiles = await sessionFiles(p, inputs.firmwareDir, log);

    const base = unitDir(p, inputs.firmwareDir, unitId);
    const dir = p.join(base, DEVICE_DIR);
    await p.mkdirp(dir);
    const verify = inputs.verify ?? 'edges';
    const probeFile = p.join(dir, PROBE_FILE);
    const headFile = p.join(dir, HEAD_FILE);
    const tailFile = p.join(dir, TAIL_FILE);
    const fullFile = verify === 'full' ? p.join(dir, FULL_FILE) : undefined;
    for (const file of [probeFile, headFile, tailFile, p.join(dir, FULL_FILE)]) await p.remove(file).catch(() => undefined);
    const unit = await readUnit(p, inputs.firmwareDir, unitId);
    // For a CID unit the folder name is the authority: it never writes unchecked.
    const expectCid = isCid(unitId) ? unitId : (unit?.emmcCid || null);
    const a = layout.android;
    // The image lives under <unit>/<folder>, the plan under <unit>/device.
    if (p.dirname(imagePath) !== p.join(base, ...src.folder.split('/'))) {
        throw new InstallerError(`${imagePath} is not where the plan expects it`);
    }
    const imageRelative = relativeToDeviceDir(`../${src.folder}/${p.basename(imagePath)}`);
    const files = {
        probe: relativeToDeviceDir(`../${DEVICE_DIR}/${PROBE_FILE}`),
        head: relativeToDeviceDir(HEAD_FILE),
        tail: relativeToDeviceDir(TAIL_FILE),
        ...(fullFile ? { full: relativeToDeviceDir(`../${DEVICE_DIR}/${FULL_FILE}`) } : {}),
    };
    const plan: MtkPlan = { id: `write-${inputs.action}-${Date.now().toString(36)}`, dir, lines: writePlan(a.start, a.size, imageRelative, files, imageSizeBytes), ...mtkFiles };
    const identityLine = expectCid
        ? `The player's identity (…${cidTail(expectCid)}) is checked before anything is written: the tool refuses a different player before its first read, and the session is also stopped as soon as the player reports a different id.`
        : `This player was read before per-player backups, so its identity cannot be checked. Make sure the connected player is the one read on ${unit?.firstSeen.slice(0, 10) ?? 'an earlier day'}.`;
    const checklist = [
        `Only the system partition is written: ${layout.hex.androidStart} + ${layout.hex.androidSize}, measured on this player (filesystem ${a.uuid.slice(0, 8)}…).`,
        `The image is ${WRITE_WHAT[inputs.action]}, ${p.basename(imagePath)} (${imageSha256.slice(0, 16)}…), checked just now.`,
        identityLine,
        'The player is connected with a data cable and will be restarted with the cable in when the tool says it is waiting.',
        'Do not unplug during the write (about 4 minutes). An interrupted write is repaired by writing again.',
        'The first and the last MiB are read back and compared with the image afterwards.',
        ...(fullFile ? ['Then the whole image is read back and compared (about six minutes more).'] : []),
    ];
    return {
        action: inputs.action, imagePath, imageSha256, imageSizeBytes, layout, unitUuid: a.uuid, firmwareVersion: src.firmwareVersion, plan,
        firmwareDir: inputs.firmwareDir, unitId, expectCid, verify, probeFile, headFile, tailFile, ...(fullFile ? { fullFile } : {}), checklist,
    };
}

export interface WriteVerification {
    ok: boolean;
    head: 'match' | 'differs' | 'missing';
    tail: 'match' | 'differs' | 'missing';
    /** The whole-image read-back; 'skipped' unless the write asked for it. */
    full: 'match' | 'differs' | 'skipped';
    detail: string;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

/**
 * Compares the head/tail read-backs with the image (tail beyond the image length counts as
 * zeros) and, for a full verification, the hash of the whole read-back with the image's.
 */
export async function verifyWrite(p: FirmwarePlatform, a: WriteArtifacts): Promise<WriteVerification> {
    const size = a.layout.android.size;
    const headStat = await p.stat(a.headFile);
    const tailStat = await p.stat(a.tailFile);
    const fullWanted = a.verify === 'full' && a.fullFile !== undefined;
    if (!headStat.exists || !tailStat.exists) {
        return { ok: false, head: headStat.exists ? 'differs' : 'missing', tail: tailStat.exists ? 'differs' : 'missing', full: 'skipped', detail: 'the read-backs are missing: the session did not complete; treat the player as possibly half-written and write again' };
    }
    const imgHead = await p.readBytes(a.imagePath, 0, HEAD_TAIL_BYTES);
    const devHead = await p.readBytes(a.headFile, 0, HEAD_TAIL_BYTES);
    const tailOffset = size - HEAD_TAIL_BYTES;
    const imgTailRaw = tailOffset < a.imageSizeBytes ? await p.readBytes(a.imagePath, tailOffset, HEAD_TAIL_BYTES) : new Uint8Array(0);
    const imgTail = new Uint8Array(HEAD_TAIL_BYTES);
    imgTail.set(imgTailRaw.subarray(0, HEAD_TAIL_BYTES));
    const devTail = await p.readBytes(a.tailFile, 0, HEAD_TAIL_BYTES);
    const head = sameBytes(devHead, imgHead.subarray(0, HEAD_TAIL_BYTES)) ? 'match' : 'differs';
    const tail = sameBytes(devTail, imgTail) ? 'match' : 'differs';
    if (head !== 'match' || tail !== 'match') {
        return { ok: false, head, tail, full: 'skipped', detail: `head ${head}, tail ${tail}: do not start the player blindly; write again or restore` };
    }
    if (!fullWanted) return { ok: true, head, tail, full: 'skipped', detail: 'first and last MiB read back identical to the image' };
    const fullStat = await p.stat(a.fullFile!);
    if (!fullStat.exists) {
        return { ok: false, head, tail, full: 'skipped', detail: 'the whole-image read-back is missing: the session did not complete; write again or restore' };
    }
    const fullSha256 = await p.sha256File(a.fullFile!);
    if (fullStat.size !== a.imageSizeBytes || fullSha256 !== a.imageSha256) {
        return { ok: false, head, tail, full: 'differs', detail: `the whole image read back differs from the image (${fullStat.size} B, sha256 ${fullSha256.slice(0, 16)}…, expected ${a.imageSizeBytes} B, ${a.imageSha256.slice(0, 16)}…): do not start the player blindly; write again or restore` };
    }
    return { ok: true, head, tail, full: 'match', detail: 'the whole image read back identical' };
}

export interface WriteOutcome {
    code: number;
    mtkLog: string[];
    verification: WriteVerification;
    /** The eMMC CID the session printed, or null when it printed none. */
    emmcCid: string | null;
    /**
     * Whether the legacy unit took the session's CID ('none': not a legacy write, or not
     * verified, or no CID printed). A failed adoption never undoes a verified write; the
     * legacy unit then stays as it was.
     */
    adoption: 'none' | 'done' | { error: string };
    /**
     * SP Flash Tool writes only: whether the player's system partition may have changed. False
     * only when `written` is 'no'. Absent on the mtkclient path, where the caller watches for the
     * first write line instead.
     */
    wroteData?: boolean;
    /**
     * SP Flash Tool writes only. 'yes': the tool started its download command. 'no': there is
     * positive evidence that it never did (it stopped at start-up, it said the connection or the
     * partition table check failed, or its own complete log of the session shows no download).
     * 'unknown': neither; the player must be treated as possibly half-written.
     */
    written?: 'yes' | 'no' | 'unknown';
    /** SP Flash Tool writes only: the write session was cancelled by the caller (RunResult.cancelled). */
    cancelled?: boolean;
}

/**
 * Which of a write's sessions is about to start. mtkclient does everything in one ('write');
 * SP Flash Tool first checks the connected player in a session of its own ('check'), and each
 * session waits for the player to be restarted.
 */
export type WriteSession = 'check' | 'write';

/**
 * THE destructive step. Runs the plan from planWrite in one mtkclient session and verifies
 * the read-backs. Callers must have obtained explicit human approval before calling this.
 * `onSession` is told before each session starts (see WriteSession).
 *
 * With an expected CID the runner first probes the mtkclient in use for its identity gate and
 * refuses one without it before handing over the plan (UncheckedToolError, sessionStarted false).
 * It kills the session during the probe read when another player answers (WrongPlayerError) or
 * none says which it is (UnconfirmedPlayerError), or, as a second net, when a tool that passed the
 * probe starts its plan without confirming the player itself (UncheckedToolError, sessionStarted
 * true); nothing has been written then, and the caller records the refusal. After a verified write from the
 * legacy unit, the CID the session printed is adopted (units/legacy/ becomes units/<cid>/).
 */
export async function executeWrite(p: FirmwarePlatform, a: WriteArtifacts, onMtk?: (progress: MtkProgress | null, line: string) => void, onSession?: (session: WriteSession) => void): Promise<WriteOutcome> {
    if (a.backend === 'spflash') return executeSpWrite(p, a, onMtk, onSession);
    onSession?.('write');
    let run: Awaited<ReturnType<typeof runPlan>>;
    let verification: WriteVerification;
    try {
        // The agent is checked again here: the plan may have waited a while for the person's approval.
        const daFile = await ensureDownloadAgent(p, a.firmwareDir);
        run = await runPlan(p, { ...a.plan, daFile }, onMtk, a.expectCid ? { expectCid: a.expectCid } : undefined);
        if (run.result.code === -2 && a.expectCid) {
            throw new WrongPlayerError(`This is not the player this software belongs to (player …${cidTail(a.expectCid)}). Nothing was written. Connect that player, or read this one first.`, a.expectCid, run.emmcCid);
        }
        if (run.result.code === -3 && a.expectCid) {
            throw new UnconfirmedPlayerError('Could not confirm which player is connected; nothing was written. Restart the player and try again.');
        }
        if (run.result.code === -4 && a.expectCid) {
            // The runner's flag first; without it only the probe's own line proves no plan was handed over, and
            // anything else, even no line, counts as started.
            const started = run.result.probeRefused === true ? false : run.lines.at(-1) !== UNCHECKED_TOOL_LINE;
            throw new UncheckedToolError(started
                ? 'The mtkclient in use ran its plan without confirming the player; the session was stopped at its first command. Nothing should have been written, but read the player again before trusting it. Rebuild the bundle (scripts/build-mtkclient.sh) or re-run scripts/setup-mtkclient-venv.sh.'
                : 'The mtkclient in use has no player identity check, so nothing was written. Rebuild the bundle (scripts/build-mtkclient.sh) or re-run scripts/setup-mtkclient-venv.sh.', started);
        }
        verification = await verifyWrite(p, a);
    } finally {
        await p.remove(a.probeFile).catch(() => undefined);
        if (a.fullFile) await p.remove(a.fullFile).catch(() => undefined);
    }
    const { result, lines, emmcCid } = run;
    if (result.code !== 0 && verification.ok) {
        verification.ok = false;
        verification.detail = `mtkclient exit ${result.code}: ${lastErrorLine(lines)}`;
    }
    let adoption: WriteOutcome['adoption'] = 'none';
    let unitId = a.unitId;
    if (verification.ok && a.unitId === LEGACY_UNIT && emmcCid && (a.action === 'restore' || a.action === 'install')) {
        try {
            await adoptLegacyUnit(p, a.firmwareDir, emmcCid, a.action);
            adoption = 'done';
            unitId = emmcCid;
        } catch (e) {
            adoption = { error: e instanceof Error ? e.message : String(e) };
        }
    }
    // The player now runs its original: an upgrade read or prepared from what it ran before must not be offered.
    if (verification.ok && a.action === 'restore') await dropUpgradeReports(p, unitDir(p, a.firmwareDir, unitId));
    return { code: result.code, mtkLog: keepTail(lines), verification, emmcCid, adoption };
}

// ---------------------------------------------------------------------------------------------
// SP Flash Tool sessions (Windows; ./spflash.ts says why they are shaped this way)
// ---------------------------------------------------------------------------------------------

/** The person's own SP Flash Tool, as the host found it. */
interface SpFlashTool { toolDir: string; daFile: string }

async function requireSpFlash(p: FirmwarePlatform): Promise<SpFlashTool> {
    if (!p.spFlashAvailable || !p.runSpFlash) throw new InstallerError('SP Flash Tool cannot be used from here');
    const found = await p.spFlashAvailable();
    if (!found.ok || !found.toolDir || !found.daFile) throw new InstallerError(`SP Flash Tool is not ready: ${found.detail}`);
    return { toolDir: found.toolDir, daFile: found.daFile };
}

function spPlan(id: string, dir: string, session: SpSession): SpFlashPlan {
    try {
        return { id, dir, xml: spFlashXml(session), session };
    } catch (e) {
        return asInstallerError(e);
    }
}

interface SpRun { result: RunResult; lines: string[]; completed: boolean; cancelled: boolean }

/**
 * One session. `completed` is the runner's word (code 0: it saw the tool's completion line), not
 * a search of the lines collected here: on the desktop the lines and the result travel on
 * different channels, and a late line must not turn a finished session into a failed one.
 * `readLengths` are the session's read-backs in order: the tool counts each one from 0 to 100,
 * callers get one figure for all of them.
 */
async function runSpSession(p: FirmwarePlatform, plan: SpFlashPlan, readLengths: number[], onLine?: (progress: MtkProgress | null, line: string) => void): Promise<SpRun> {
    const lines: string[] = [];
    const overall = spReadProgress(readLengths);
    const result = await p.runSpFlash!(plan, (line) => {
        lines.push(line);
        const progress = parseSpFlashLine(line);
        onLine?.(progress?.phase === 'read' ? { phase: 'read', percent: overall(line) } : progress, line);
    });
    // The line that names a refused partition table comes with the result (platform.ts,
    // tableRefusal): the runner may have it from the tool's own log only, or the log line may
    // still be on its way. It is put with the session's lines unless it is already there.
    const refusal = result.spFlash?.tableRefusal;
    if (refusal && parsePmtChange(refusal) && !lines.some((line) => line.includes(refusal))) {
        lines.push(refusal);
        onLine?.(null, refusal);
    }
    return { result, lines, completed: result.code === 0, cancelled: result.cancelled === true };
}

/**
 * Whether the tool stopped at start-up, before it looked for a player: its own exit codes for
 * "the agent, the scatter or an image did not load" and "bad instructions", unless the runner saw
 * it get further. -1 is also the runner's "could not be started", which is told apart by the
 * runner having seen no output.
 */
function stoppedAtStartup(run: SpRun): boolean {
    if (run.completed || run.result.spFlash?.reachedDevice) return false;
    const code = run.result.code | 0;
    if (code === -1) return run.result.spFlash !== undefined;
    return (SP_STARTUP_EXIT_CODES as readonly number[]).includes(code);
}

/** The player's preloader image for SP Flash Tool's memory set-up (./da.ts, ensurePreloader); undefined when none is known for this player. */
async function spPreloader(p: FirmwarePlatform, firmwareDir: string, manifest: FirmwareManifest, log: (line: string) => void, pin?: DownloadAgentPin): Promise<string | undefined> {
    return ensurePreloader(p, firmwareDir, preloaderFileName(manifest), log, pin ? { pin } : {});
}

/** Puts the preloader image into `dir` under the name the player's partition table gives it, where the tool looks for it. */
async function placePreloader(p: FirmwarePlatform, preloaderFile: string, manifest: FirmwareManifest, dir: string): Promise<string> {
    const name = preloaderFileName(manifest);
    if (!name) throw new InstallerError('the partition table names no preloader image');
    const dest = p.join(dir, name);
    await p.copyFile(preloaderFile, dest);
    return dest;
}

/**
 * A session that only reads, on a player nothing has been prepared for yet (the first read).
 *
 * The first run on a real Y2 (2026-12-14) showed what the tool needs: with the player's scatter
 * loaded and no images it found the player and then stopped with S_DL_GET_DRAM_SETTING_FAIL
 * (5054), because it takes the player's memory settings from the preloader image and none was
 * loaded. So when a preloader is known (`preloaderFile`), the session is first tried with it:
 *   1. a scatter in which the preloader is the only partition that names an image, with that
 *      image beside it (the tool loads it by name; nothing in a read session writes it);
 *   2. the player's own scatter with the preloader image beside it and no other image.
 * Then the shapes from before, which load no preloader and are what a player gets for which
 * none is known:
 *   3. the player's own scatter, and an image list that loads nothing;
 *   4. the same scatter, and the tool's own search for images (the folder holds none);
 *   5. no scatter at all (the chip and the storage named in the configuration instead).
 * A later shape is only tried when the tool stopped at start-up, before it looked for a player
 * (that costs a second or two and nothing of the person's). Once the tool looks for a player its
 * result stands, whatever it is.
 */
async function runSpRead(p: FirmwarePlatform, tool: SpFlashTool, manifest: FirmwareManifest, dir: string, reads: SpReadItem[], onLine: ((progress: MtkProgress | null, line: string) => void) | undefined, log: (line: string) => void, preloaderFile?: string): Promise<SpRun> {
    const base = { chip: manifest.platform.soc, daFile: tool.daFile, reads };
    const shapes: Array<{ what: string; session: SpSession }> = [];
    if (preloaderFile) {
        const onlyDir = p.join(dir, 'table-preloader');
        await p.mkdirp(onlyDir);
        await placePreloader(p, preloaderFile, manifest, onlyDir);
        const onlyScatter = p.join(onlyDir, SP_SCATTER_FILE);
        try {
            await p.writeText(onlyScatter, readScatter(manifest));
        } catch (e) {
            return asInstallerError(e);
        }
        shapes.push({ what: 'the partition table and the preloader image loaded', session: { ...base, scatterFile: onlyScatter } });
        const stockDir = p.join(dir, 'table-stock');
        await p.mkdirp(stockDir);
        await placePreloader(p, preloaderFile, manifest, stockDir);
        const stockWithPreloader = p.join(stockDir, SP_SCATTER_FILE);
        await p.writeText(stockWithPreloader, stockScatter(manifest));
        shapes.push({ what: 'the player’s own partition table and the preloader image loaded', session: { ...base, scatterFile: stockWithPreloader } });
    }
    const tableDir = p.join(dir, 'table');
    await p.mkdirp(tableDir);
    const scatterFile = p.join(tableDir, SP_SCATTER_FILE);
    await p.writeText(scatterFile, stockScatter(manifest));
    shapes.push(
        { what: 'the partition table loaded and no images', session: { ...base, scatterFile, roms: 'none' } },
        { what: 'the partition table loaded', session: { ...base, scatterFile } },
        { what: 'no partition table', session: base },
    );
    const lines: string[] = [];
    let run: SpRun | null = null;
    for (const [at, shape] of shapes.entries()) {
        if (run) log(`SP Flash Tool stopped before it looked for the player (exit ${run.result.code}: ${lastSpFlashError(run.lines)}); trying again with ${shape.what}`);
        run = await runSpSession(p, spPlan(`read-${at + 1}`, dir, shape.session), reads.map((item) => item.length), onLine);
        lines.push(...run.lines);
        if (run.cancelled) throw new ToolError('cancelled');
        if (!stoppedAtStartup(run)) break;
    }
    return { ...run!, lines };
}

/**
 * The SP Flash Tool write: a scatter beside the image in which ANDROID is the only downloadable
 * partition, a check session (three 4 KiB read-backs: the system superblock, the next
 * partition's, and the block that names the software) and the write session (Download Only by
 * that scatter, then the head and tail read-backs, and the whole image when asked). The check
 * session loads the same scatter and image as the write, so a tool that will not take them says
 * so before the player is touched.
 *
 * What the check is and is not. It compares software: the connected player must carry the build
 * this image was made from, in a partition of the expected size. It cannot say which player that
 * is (the tool reports no chip id), and it runs in a session of its own: the tool ends, the
 * player is restarted, and the write session takes whatever player answers next. The tool's
 * console mode fixes the order of its commands (download before read-back), so the two cannot
 * share one connection. A player swapped in between the sessions is not noticed here; the tool's
 * own comparison of the scatter with the player's partition table is then the only guard.
 */
async function planSpWrite(p: FirmwarePlatform, inputs: WriteInputs, unitId: string, src: WriteSource, imageSha256: string, imageSizeBytes: number): Promise<WriteArtifacts> {
    const { layout, imagePath } = src;
    const tool = await requireSpFlash(p);
    const unit = await readUnit(p, inputs.firmwareDir, unitId);
    if (!unit?.anchor) throw new InstallerError('this player’s folder does not say what its software is; read the player again');
    if (!src.manifest) throw new InstallerError('the read did not identify this player’s firmware; read the player again');
    const problems = spFlashLayoutProblems(layout, src.manifest);
    if (problems.length) throw new InstallerError(`this player cannot be written through SP Flash Tool: ${problems.join('; ')}`);
    if (inputs.repairUnfinishedWrite && !(await loadUnfinishedWrite(p, inputs.firmwareDir, unitId))) {
        throw new InstallerError('no unfinished write is recorded for this player, so the check before the write cannot be left out');
    }
    if (imageSizeBytes % 512 !== 0) throw new InstallerError(`${p.basename(imagePath)} is not a whole number of sectors`);
    // The image must be of the same software as the player it is for: same file, same place.
    const anchor = await locateAnchor(p, imagePath).catch(asInstallerError);
    if (!sameAnchor(anchor, unit.anchor)) throw new InstallerError(`${p.basename(imagePath)} is not made from this player’s software; read the player again`);
    const a = layout.android;
    const anchorStart = a.start + anchor.block * anchor.blockSize;
    if (anchorStart + anchor.blockSize > a.end) throw new InstallerError('the block that names the software lies outside the system partition');

    const base = unitDir(p, inputs.firmwareDir, unitId);
    const dir = p.join(base, DEVICE_DIR);
    await p.mkdirp(dir);
    if (p.dirname(imagePath) !== p.join(base, ...src.folder.split('/'))) throw new InstallerError(`${imagePath} is not where the plan expects it`);
    const verify = inputs.verify ?? 'edges';
    const headFile = p.join(dir, HEAD_FILE);
    const tailFile = p.join(dir, TAIL_FILE);
    const fullFile = verify === 'full' ? p.join(dir, FULL_FILE) : undefined;
    const superblockFile = p.join(dir, CHECK_SUPERBLOCK_FILE);
    const endFile = p.join(dir, CHECK_END_FILE);
    const anchorFile = p.join(dir, CHECK_ANCHOR_FILE);
    for (const file of [headFile, tailFile, p.join(dir, FULL_FILE), superblockFile, endFile, anchorFile, p.join(dir, PROBE_FILE)]) await p.remove(file).catch(() => undefined);

    const scatterFile = p.join(p.dirname(imagePath), SP_SCATTER_FILE);
    let scatterText: string;
    try {
        scatterText = await withKnownTableSizes(p, dir, androidOnlyScatter(src.manifest, p.basename(imagePath)));
    } catch (e) {
        return asInstallerError(e);
    }
    await p.writeText(scatterFile, scatterText);
    // The check session reads only, and loads the preloader for the player's memory settings (see runSpRead).
    const preloaderFile = inputs.skipPlayerCheck || inputs.repairUnfinishedWrite ? undefined : await spPreloader(p, inputs.firmwareDir, src.manifest, () => undefined, inputs.preloaderPin);
    const preloaderName = preloaderFile ? preloaderFileName(src.manifest) ?? undefined : undefined;
    let checkScatterText: string | undefined;
    if (preloaderFile && preloaderName) {
        try {
            checkScatterText = readScatter(src.manifest, p.basename(imagePath));
        } catch (e) {
            return asInstallerError(e);
        }
        await p.remove(p.join(p.dirname(imagePath), preloaderName)).catch(() => undefined);
    }

    const id = `write-${inputs.action}-${Date.now().toString(36)}`;
    const session = { chip: src.manifest.platform.soc, daFile: tool.daFile, scatterFile };
    const checkReads: SpReadItem[] = [
        { start: a.start, length: SP_READ_UNIT, file: superblockFile },
        { start: a.end, length: SP_READ_UNIT, file: endFile },
        { start: anchorStart, length: Math.max(anchor.blockSize, SP_READ_UNIT), file: anchorFile },
    ];
    const check = inputs.skipPlayerCheck || inputs.repairUnfinishedWrite ? null : spPlan(`${id}-check`, dir, { ...session, reads: checkReads });
    const reads: SpReadItem[] = [
        { start: a.start, length: HEAD_TAIL_BYTES, file: headFile },
        { start: a.start + a.size - HEAD_TAIL_BYTES, length: HEAD_TAIL_BYTES, file: tailFile },
        ...(fullFile ? [{ start: a.start, length: imageSizeBytes, file: fullFile }] : []),
    ];
    const write = spPlan(id, dir, { ...session, download: true, reads });
    const table = targetPartition(src.manifest);
    const checklist = [
        `Only the system partition is written, where the player’s own partition table puts it (${table.name}, ${table.physicalStart} + ${table.size}). SP Flash Tool compares that table with the player before it writes, and the read found the partition exactly there.`,
        `The image is ${WRITE_WHAT[inputs.action]}, ${p.basename(imagePath)} (${imageSha256.slice(0, 16)}…), checked just now.`,
        check
            ? 'SP Flash Tool does not report the chip’s own id, so what is checked is the player’s software, not which player it is: a first short session reads three small pieces back, and nothing is written unless they are the ones this image was made from. Any player with exactly the same factory software passes.'
            : inputs.repairUnfinishedWrite
                ? 'The last write to this player did not finish, so its software cannot be checked first. Make sure the connected player is the one that was being written.'
                : 'The check of the connected player’s software was switched off for this write. Make sure the connected player is the one this image belongs to.',
        check
            ? 'The player is connected with a data cable and is restarted with the cable in twice: once for the check, once for the write, each time when the tool says it is waiting. Keep the same player connected for both: the write goes to whichever player answers the second time, and that is not checked again.'
            : 'The player is connected with a data cable and will be restarted with the cable in when the tool says it is waiting.',
        'Do not unplug during the write. An interrupted write is repaired by writing again.',
        'The first and the last MiB are read back and compared with the image afterwards.',
        ...(fullFile ? ['Then the whole image is read back and compared.'] : []),
        'After the write the player restarts by itself. If its screen stays dark, press the little hole once.',
    ];
    return {
        action: inputs.action, imagePath, imageSha256, imageSizeBytes, layout, unitUuid: a.uuid, firmwareVersion: src.firmwareVersion,
        plan: { id, dir, lines: [] }, backend: 'spflash',
        spFlash: { check, write, scatterFile, scatterText, ...(checkScatterText && preloaderFile && preloaderName ? { checkScatterText, preloaderFile, preloaderName } : {}), anchor, superblockFile, endFile, anchorFile, checkLengths: checkReads.map((item) => item.length), writeLengths: reads.map((item) => item.length) },
        firmwareDir: inputs.firmwareDir, unitId, expectCid: null, verify, probeFile: anchorFile, headFile, tailFile, ...(fullFile ? { fullFile } : {}), checklist,
    };
}

/** What the check session's read-backs say about the connected player's software; null when it is what the image was made from. */
async function checkConnectedPlayer(p: FirmwarePlatform, a: WriteArtifacts, sp: SpFlashWrite): Promise<string | null> {
    const superblock = parseSuperblock(await p.readBytes(sp.superblockFile, 0, SP_READ_UNIT));
    if (!superblock || superblock.fsBytes !== a.layout.android.size) return 'the system partition of the connected player is not what was read on this computer';
    if (!parseSuperblock(await p.readBytes(sp.endFile, 0, SP_READ_UNIT))) return 'the partition after the system partition is not where it was when this player was read';
    if (!(await anchorMatches(p, sp.anchor, sp.anchorFile))) return 'the connected player does not carry the software this image was made from';
    return null;
}

/**
 * THE destructive step through SP Flash Tool: the check session, then the write session.
 *
 * How the result is read (the tool's exit code alone is not trusted either way; the community's
 * updater found it non-zero after good writes and zero after partial ones):
 *   - verified: the tool said its download succeeded AND read-backs made by this very session
 *     match the image. Normally it also printed its completion line; if it did not (it sometimes
 *     dies while tidying up), the write still counts, with a note that the player may need
 *     restarting by hand. Matching read-backs without the tool's word are not enough: the first
 *     and last MiB of two images of the same software can be identical.
 *   - not written (`written: 'no'`): only on positive evidence. The tool stopped at start-up, or
 *     said it stopped before any write (no player, no agent, the partition table refused), or
 *     its own complete log of the session shows no download. Missing download lines on the pipes
 *     prove nothing, because output can be lost.
 *   - anything else: not verified, possibly half-written (`written: 'yes'` or 'unknown').
 * A session that writes ends with the player restarting itself; one that stops early leaves it
 * waiting with a dark screen.
 *
 * While a write may have begun and is not verified, the unit's device/ holds
 * UNFINISHED_WRITE_FILE. A later check that cannot recognise the player's software then throws
 * UnfinishedWriteError instead of WrongPlayerError, and planWrite's `repairUnfinishedWrite`
 * writes without the check: an interrupted write can leave the filesystem the check reads
 * unreadable, and it must not lock the player out of the write that repairs it.
 */
/** In a player's device folder: the sizes this player's own partition table gave for partitions the scatter leaves open, learnt from a refused write. */
const SP_TABLE_SIZES_FILE = 'player-table-sizes.json';

/** The scatter adjusted to the player's table, when the tool's lines say it refused over a size the scatter leaves open (withPlayerPartitionSize). */
function playerTableFix(scatter: string, lines: string[]): { scatter: string; change: PmtChange } | null {
    for (const line of lines) {
        const change = parsePmtChange(line);
        if (!change) continue;
        const fixed = withPlayerPartitionSize(scatter, change);
        return fixed ? { scatter: fixed, change } : null;
    }
    return null;
}

/** A scatter with the sizes learnt from an earlier refused write on this computer, where they still apply; otherwise as given. */
async function withKnownTableSizes(p: FirmwarePlatform, dir: string, scatter: string): Promise<string> {
    try {
        const file = p.join(dir, SP_TABLE_SIZES_FILE);
        if (!(await p.stat(file)).exists) return scatter;
        const known = JSON.parse(await p.readText(file)) as Record<string, unknown>;
        let out = scatter;
        for (const [name, size] of Object.entries(known)) {
            if (typeof size !== 'string' || !/^0x[0-9a-f]+$/i.test(size)) continue;
            const start = Number.parseInt(new RegExp(`partition_name: ${name.replace(/[^A-Za-z0-9_]/g, '')}\\n(?:  .*\\n)*?  linear_start_addr: (\\S+)`).exec(out)?.[1] ?? '', 16);
            if (!Number.isFinite(start)) continue;
            out = withPlayerPartitionSize(out, { name, playerStart: start, scatterStart: start, playerSize: Number.parseInt(size, 16), scatterSize: 0 }) ?? out;
        }
        return out;
    } catch {
        return scatter;
    }
}

async function executeSpWrite(p: FirmwarePlatform, a: WriteArtifacts, onMtk?: (progress: MtkProgress | null, line: string) => void, onSession?: (session: WriteSession) => void): Promise<WriteOutcome> {
    const sp = a.spFlash;
    if (!sp) throw new InstallerError('this write was not planned for SP Flash Tool');
    await requireSpFlash(p);
    const unfinishedFile = p.join(unitDir(p, a.firmwareDir, a.unitId), DEVICE_DIR, UNFINISHED_WRITE_FILE);
    const hadUnfinished = (await loadUnfinishedWrite(p, a.firmwareDir, a.unitId)) !== null;
    const lines: string[] = [];
    let code: number;
    let verification: WriteVerification;
    let written: 'yes' | 'no' | 'unknown';
    let cancelled = false;
    try {
        if (sp.check) {
            onSession?.('check');
            // The check session's scatter also names the preloader, which the tool needs for the
            // player's memory settings. It is put back to the write's scatter before anything else
            // happens, whatever the session did: a write session must never find the other one.
            const placed = sp.checkScatterText && sp.preloaderFile && sp.preloaderName && sp.scatterText ? p.join(p.dirname(sp.scatterFile), sp.preloaderName) : null;
            let check: SpRun;
            try {
                if (placed) {
                    await p.copyFile(sp.preloaderFile!, placed);
                    await p.writeText(sp.scatterFile, sp.checkScatterText!);
                }
                check = await runSpSession(p, sp.check, sp.checkLengths, onMtk);
            } finally {
                if (placed) {
                    await p.writeText(sp.scatterFile, sp.scatterText!);
                    await p.remove(placed).catch(() => undefined);
                }
            }
            lines.push(...check.lines);
            if (check.cancelled) throw new ToolError('cancelled');
            if (stoppedAtStartup(check)) {
                throw new InstallerError(`SP Flash Tool would not load the prepared image and its partition table (exit ${check.result.code}: ${lastSpFlashError(check.lines)}). The player was not touched.`);
            }
            const files = await Promise.all([sp.superblockFile, sp.endFile, sp.anchorFile].map((file) => p.stat(file)));
            if (!check.completed || files.some((file) => !file.exists || file.size < 512)) {
                throw new UnconfirmedPlayerError(`Could not check the software on the connected player (${lastSpFlashError(check.lines)}). Nothing was written. Restart the player and try again.`);
            }
            const problem = await checkConnectedPlayer(p, a, sp);
            if (problem && hadUnfinished) {
                throw new UnfinishedWriteError(`The software on the connected player could not be recognised (${problem}), and the last write to this player did not finish, which can leave it like this. Nothing was written this time. If the connected player is the one that was being written, it can be written again without this check.`, a.unitId);
            }
            if (problem) throw new WrongPlayerError(`The connected player does not carry the software this image was made for: ${problem}. Nothing was written. Connect the player that was read, or read this one first.`, a.unitId, null);
        }
        if (sp.scatterText !== undefined && (await p.readText(sp.scatterFile)) !== sp.scatterText) {
            throw new InstallerError('the partition table prepared for the write is not the one that was planned. Nothing was written. Start the write again.');
        }
        // Read-backs of an earlier attempt must never stand in for this one's.
        for (const file of [a.headFile, a.tailFile, ...(a.fullFile ? [a.fullFile] : [])]) await p.remove(file).catch(() => undefined);
        await p.writeText(unfinishedFile, JSON.stringify({ at: new Date().toISOString(), action: a.action, imageSha256: a.imageSha256 } satisfies UnfinishedWrite, null, 2) + '\n');
        onSession?.('write');
        let write = await runSpSession(p, sp.write, sp.writeLengths, onMtk);
        lines.push(...write.lines);
        // The tool refused because the player's table gives a partition a size the scatter leaves
        // open (FAT): nothing was written. The scatter is given the player's own figure and the
        // write is started once more; the player has to be restarted for it, as for any session.
        const adjusted = sp.scatterText !== undefined && !write.cancelled && !write.result.spFlash?.wroteData ? playerTableFix(sp.scatterText, write.lines) : null;
        if (adjusted) {
            const note = `SP Flash Tool refused to write because this player’s partition table gives ${adjusted.change.name} the size 0x${adjusted.change.playerSize.toString(16)} where the scatter leaves it open. Nothing was written. Trying once more with the player’s own figure: restart the player again.`;
            lines.push(note);
            onMtk?.(null, note);
            await p.writeText(sp.scatterFile, adjusted.scatter);
            sp.scatterText = adjusted.scatter;
            await p.writeText(p.join(unitDir(p, a.firmwareDir, a.unitId), DEVICE_DIR, SP_TABLE_SIZES_FILE), JSON.stringify({ [adjusted.change.name]: `0x${adjusted.change.playerSize.toString(16)}` }, null, 2) + '\n').catch(() => undefined);
            for (const file of [a.headFile, a.tailFile, ...(a.fullFile ? [a.fullFile] : [])]) await p.remove(file).catch(() => undefined);
            onSession?.('write');
            write = await runSpSession(p, sp.write, sp.writeLengths, onMtk);
            lines.push(...write.lines);
        }
        code = write.result.code;
        cancelled = write.cancelled;
        const seen = write.result.spFlash;
        const atStartup = stoppedAtStartup(write);
        written = seen?.wroteData ? 'yes' : atStartup || (seen && (seen.stoppedBeforeWrite || seen.ownLog)) ? 'no' : 'unknown';
        verification = await verifyWrite(p, a);
        const why = () => lastSpFlashError(write.lines);
        const stopped = cancelled ? 'was cancelled' : `stopped (exit ${code}: ${why()})`;
        if (seen?.downloadSucceeded && write.completed) {
            // The tool restarts the player after a write whatever the read-backs say.
            if (!verification.ok) verification.detail = `${verification.detail.replace('do not start the player blindly; ', '')}. SP Flash Tool restarts the player by itself after a write, so it may already be starting`;
        } else if (seen?.downloadSucceeded && verification.ok) {
            code = 0;
            verification.detail = `${verification.detail}; SP Flash Tool did not finish cleanly afterwards (exit ${write.result.code}), so if the player’s screen stays dark, restart it by hand`;
        } else {
            const matched = verification.ok;
            verification.ok = false;
            if (code === 0) code = 1;
            verification.detail = atStartup
                ? `SP Flash Tool would not load the prepared image and its partition table (exit ${code}: ${why()}). Nothing was sent to the player`
                : written === 'no'
                    ? `SP Flash Tool ${cancelled ? 'was cancelled' : 'stopped'} before it wrote anything${cancelled ? '' : ` (exit ${code}): ${why()}`}`
                    : seen?.downloadSucceeded
                        ? `SP Flash Tool said the write succeeded, but the read-back that confirms it did not finish (${cancelled ? 'cancelled' : `exit ${code}: ${why()}`}). Restart the player by hand; if it does not start properly, write again`
                        : matched
                            ? `the read-backs match the image, but SP Flash Tool did not say the write succeeded (${cancelled ? 'cancelled' : `exit ${write.result.code}: ${why()}`}); write again to be sure`
                            : written === 'unknown'
                                ? `SP Flash Tool ${stopped}, and what it printed does not show whether the write had begun. Treat the player as possibly half-written: write again, or restore`
                                : `SP Flash Tool ${stopped}. Treat the player as possibly half-written: write again, or restore`;
        }
    } finally {
        for (const file of [sp.superblockFile, sp.endFile, sp.anchorFile]) await p.remove(file).catch(() => undefined);
        if (a.fullFile) await p.remove(a.fullFile).catch(() => undefined);
    }
    // The record of an unfinished write goes once the player is known good, or known untouched by this attempt and every earlier one.
    if (verification.ok || (written === 'no' && !hadUnfinished)) await p.remove(unfinishedFile).catch(() => undefined);
    // The player now runs its original: an upgrade read or prepared from what it ran before must not be offered.
    if (verification.ok && a.action === 'restore') await dropUpgradeReports(p, unitDir(p, a.firmwareDir, a.unitId));
    return { code, mtkLog: keepTail(lines), verification, emmcCid: null, adoption: 'none', wroteData: written !== 'no', written, ...(cancelled ? { cancelled } : {}) };
}

// ---------------------------------------------------------------------------------------------
// Package flow (manual Windows kit)
// ---------------------------------------------------------------------------------------------

export interface FlashInputs {
    manifest: FirmwareManifest;
    /** The firmware dir; the package flow reads and writes under its package/. */
    firmwareDir: string;
    action: FlashAction;
    /** Path of SP Flash Tool's flash_tool.exe, or null when the plan is for manual use. */
    flashToolExe: string | null;
}

export interface FlashArtifacts {
    action: FlashAction;
    plan: FlashPlan;
    imagePath: string;
    imageSha256: string;
    xmlPath: string;
    checklistPath: string;
    downloadAgentPath: string;
    downloadAgentPresent: boolean;
}

/**
 * Writes the console-mode XML for one action. Re-hashes the image it points at so a plan can
 * never reference an image that changed since it was verified. Package-origin reports only:
 * a device-sourced image has no scatter to plan against (and the scatter is not the unit's layout).
 */
export async function planFlash(p: FirmwarePlatform, inputs: FlashInputs, log: (line: string) => void = () => undefined): Promise<FlashArtifacts> {
    if (inputs.action === 'upgrade') throw new InstallerError('SP Flash Tool plans cover install and restore only; upgrades go through mtkclient (planWrite)');
    await migrateFlatLayout(p, inputs.firmwareDir);
    const report = await loadPackagePrepareReport(p, inputs.firmwareDir);
    if (!report) throw new InstallerError('no prepared firmware found; run Prepare first');
    if (report.firmwareVersion !== inputs.manifest.firmwareVersion) throw new InstallerError(`prepared firmware is ${report.firmwareVersion}, manifest is ${inputs.manifest.firmwareVersion}`);
    if (report.stock.origin !== 'package' || !report.stock.scatterPath) throw new InstallerError('SP Flash Tool plans need an image prepared from the firmware package; this one came from the player');
    const imagePath = inputs.action === 'install' ? report.output.path : report.stock.systemImage;
    const expected = inputs.action === 'install' ? report.output.sha256 : report.stock.systemSha256;
    log(`checking ${p.basename(imagePath)}`);
    const imageSha256 = await p.sha256File(imagePath);
    if (imageSha256 !== expected) throw new InstallerError(`${p.basename(imagePath)} has changed since it was prepared (hash mismatch); run Prepare again`);
    const scatterText = await p.readText(report.stock.scatterPath);
    const scatter = parseScatter(scatterText);
    const toolDir = inputs.flashToolExe ? p.dirname(inputs.flashToolExe) : null;
    const downloadAgentPath = toolDir ? p.join(toolDir, DOWNLOAD_AGENT) : `[SP Flash Tool folder]/${DOWNLOAD_AGENT}`;
    const downloadAgentPresent = toolDir ? (await p.stat(downloadAgentPath)).exists : false;
    if (inputs.flashToolExe && p.basename(inputs.flashToolExe).toLowerCase() !== FLASH_TOOL_EXE) throw new InstallerError(`expected ${FLASH_TOOL_EXE}, got ${p.basename(inputs.flashToolExe)}`);
    const plan = buildFlashPlan({ manifest: inputs.manifest, scatter, imagePath, scatterPath: report.stock.scatterPath, downloadAgentPath });
    const outDir = p.join(packageDir(p, inputs.firmwareDir), OUT_DIR);
    const xmlPath = p.join(outDir, `spflash-${inputs.action}-android-only.xml`);
    const checklistPath = p.join(outDir, `FLASH-CHECKLIST-${inputs.action}.txt`);
    const checklist = [...plan.checklist];
    if (inputs.action === 'restore') checklist[2] = `${plan.partitionName} points at the untouched stock system.img (${imageSha256.slice(0, 12)}…).`;
    await p.writeText(xmlPath, plan.spFlashToolXml);
    await p.writeText(checklistPath, checklist.map((c, i) => `${i + 1}. ${c}`).join('\n') + '\n');
    await p.writeText(p.join(outDir, `mtkclient-${inputs.action}-android-only.script`), plan.mtkclientScript);
    return { action: inputs.action, plan: { ...plan, checklist }, imagePath, imageSha256, xmlPath, checklistPath, downloadAgentPath, downloadAgentPresent };
}

export interface InstallRecordEntry {
    at: string;
    action: FlashAction | 'prepare' | 'read';
    firmwareVersion: string;
    stockSystemSha256: string;
    imageSha256: string;
    apkSha256?: string;
    apkVersion?: string;
    /** SHA-256 of the APK's signing certificate (./apk.ts). */
    apkSigner?: string;
    /** What the tool reported: exit code, or 'manual' when the user flashed by hand. */
    outcome: string;
    origin?: StockOrigin;
    /** ext4 UUID of the unit's system filesystem as read: identifies the player across sessions. */
    unitUuid?: string;
    /** The units/ folder the entry is about (eMMC CID or 'legacy'). */
    unitId?: string;
    deviceId?: string;
    notes?: string;
}

/** Appends to install-record.json (one history per computer, at the top of the firmware dir). */
export async function recordInstall(p: FirmwarePlatform, firmwareDir: string, entry: InstallRecordEntry): Promise<InstallRecordEntry[]> {
    const file = p.join(firmwareDir, RECORD_FILE);
    const entries = await readInstallRecord(p, firmwareDir);
    entries.push(entry);
    await p.writeText(file, JSON.stringify({ version: 1, entries }, null, 2) + '\n');
    return entries;
}

export async function readInstallRecord(p: FirmwarePlatform, firmwareDir: string): Promise<InstallRecordEntry[]> {
    await migrateFlatLayout(p, firmwareDir);
    const file = p.join(firmwareDir, RECORD_FILE);
    if (!(await p.stat(file)).exists) return [];
    try {
        const parsed = JSON.parse(await p.readText(file)) as { version: number; entries: InstallRecordEntry[] };
        return Array.isArray(parsed.entries) ? parsed.entries : [];
    } catch {
        return [];
    }
}

export { StockError };
