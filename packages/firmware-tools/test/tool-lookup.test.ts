// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findTool, toolFileNames } from '../src/node.js';

describe('finding a tool by name', () => {
    it('looks for the .exe first on Windows, and only for the bare name elsewhere', () => {
        expect(toolFileNames('debugfs', 'win32')).toEqual(['debugfs.exe', 'debugfs']);
        expect(toolFileNames('flash_tool.exe', 'win32')).toEqual(['flash_tool.exe']);
        expect(toolFileNames('debugfs', 'darwin')).toEqual(['debugfs']);
    });

    it('finds a bundled .exe when asked the Windows way', async () => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'tools-'));
        try {
            await writeFile(path.join(dir, 'e2fsck.exe'), '');
            await chmod(path.join(dir, 'e2fsck.exe'), 0o755);
            expect(await findTool('e2fsck', [], [dir], 'win32')).toBe(path.join(dir, 'e2fsck.exe'));
            expect(await findTool('e2fsck', [], [dir], 'linux')).not.toBe(path.join(dir, 'e2fsck.exe'));
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});
