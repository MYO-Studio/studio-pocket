#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
# Copyright (C) 2026 Ashworth Digital Ltd
# This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
# commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

# A stand-in for MediaTek's `flash_tool.exe -r -i <config.xml>` (SP Flash Tool v5.1904, console
# mode) used by the tests. The tests copy it to <tool dir>/flash_tool.exe. It is NOT the tool and
# holds none of its code: it reads the same XML and prints the lines the real tool prints at the
# same points (taken from its published source), so the engine and the runner can be exercised
# without a Windows computer or a player.
#
# FAKE_SP_DEVICE      a file that plays the eMMC (the same file fake-mtk.sh uses)
# FAKE_SP_USER_START  where the user area starts in that file (hex or decimal; default 0)
# FAKE_SP_SHIFT       the tool's read-back address minus the scatter's physical address (default 0):
#                     a read at A returns the user area's bytes at A - shift; below the shift it reads zeros
# FAKE_SP_PMT         "NAME:start:size" (hex, start as linear_start_addr): the partition table "on the player" for that one
#                     partition; a download whose scatter says otherwise is refused, as the tool does
# FAKE_SP_REFUSE      comma list of session shapes the tool's start-up refuses with exit -3:
#                     rom-list (a scatter with an image list), autoload-missing (a scatter, no list,
#                     and a downloadable image that is not there), autoload-single (a scatter that
#                     marks exactly one partition downloadable), no-scatter
# FAKE_SP_NEED_PRELOADER  1: the player's memory must be set up from a preloader image, as on a real
#                     Y2: unless the scatter names an image for PRELOADER and the tool loaded it, the
#                     session stops after finding the player with S_DL_GET_DRAM_SETTING_FAIL (5054)
# FAKE_SP_FAIL        connect | download | readback | after-download | exit-code
#                     connect: no player is found; download: stops half-way through the image;
#                     readback: stops at the first read-back (after a download, if there is one);
#                     after-download: everything runs but the tool dies before its last line;
#                     exit-code: everything runs, last line printed, then exit 1
# FAKE_SP_LINGER      seconds to keep running after the last line (a tool that does not exit)
# FAKE_SP_SILENT      1: print nothing (a console that did not reach the pipes)
# FAKE_SP_LOSSY       1: the lines of the download command do not reach the pipes (the rest do)
# FAKE_SP_LOG_DIR     every line also goes to <dir>/SP_FT_Dump_x/QT_FLASH_TOOL.log, the tool's own log
# FAKE_SP_RECORD      a file that gets one line per run: the session's shape and its arguments
set -uo pipefail
[ "${1:-}" = "-r" ] || { echo "Invalid parameter."; exit 255; }
[ "${2:-}" = "-i" ] || { echo "Invalid parameter."; exit 255; }
CONFIG="${3:-}"
[ -f "console_mode.xsd" ] || { echo "Invalid xml file"; exit 255; }
exec python3 -I - "$CONFIG" <<'PY'
import os, sys, time, xml.etree.ElementTree as ET

silent = os.environ.get('FAKE_SP_SILENT') == '1'
log_dir = os.environ.get('FAKE_SP_LOG_DIR')
own_log = None
lossy = os.environ.get('FAKE_SP_LOSSY') == '1'
if log_dir:
    os.makedirs(os.path.join(log_dir, 'SP_FT_Dump_x'), exist_ok=True)
    own_log = open(os.path.join(log_dir, 'SP_FT_Dump_x', 'QT_FLASH_TOOL.log'), 'w')

def say(text, func='ConsoleMode::ConsoleModeEntry::Run', src='ConsoleModeEntry.cpp', line=1):
    out = '12/05/2026 10:00:00.000 FlashTool[1234][5678][D]: %s(): %s(%s,%d)' % (func, text, src, line)
    if own_log:
        own_log.write(out + '\n'); own_log.flush()
    if not silent and not (lossy and ('Download' in src or 'DLOnly' in src)):
        sys.stdout.write(out + '\n'); sys.stdout.flush()

def num(name, default=0):
    return int(os.environ.get(name, str(default)), 0)

def leave(code):
    if own_log: own_log.close()
    sys.stdout.flush()
    os._exit(code & 0xFF)

config = sys.argv[1]
root = ET.parse(config).getroot()
general = root.find('general')
scatter = (general.findtext('scatter') or '').strip()
agent = (general.findtext('download-agent') or '').strip()
roms = general.find('rom-list').findall('rom') if general.find('rom-list') is not None else []
commands = root.find('commands')
download = commands.find('download-only') is not None
items = commands.findall('./readback/readback-list/readback-rom-item')
refuse = set(filter(None, os.environ.get('FAKE_SP_REFUSE', '').split(',')))
fail = os.environ.get('FAKE_SP_FAIL', '')
connection = general.find('connection')

record = os.environ.get('FAKE_SP_RECORD')
if record:
    with open(record, 'a') as fh:
        fh.write('scatter=%s roms=%s download=%d reads=%d power=%s timeout=%s cwd=%s\n' % (
            os.path.basename(scatter) if scatter else '-', 'list' if roms else 'auto', int(download), len(items),
            connection.get('power'), connection.get('timeout-count'), os.getcwd()))

def parse_scatter(path):
    parts, cur = [], None
    for raw in open(path):
        line = raw.strip()
        if line.startswith('- partition_index:'):
            cur = {}; parts.append(cur)
        elif cur is not None and ':' in line:
            key, value = line.split(':', 1)
            cur[key.strip()] = value.strip()
    return parts

say('Begin')
say('General Command exec', 'GeneralCommand::exec', 'GeneralCommand.cpp', 17)
if not os.path.isfile(agent):
    say('Load DA failed', 'GeneralCommand::LoadDA', 'GeneralCommand.cpp', 130); leave(-3)
parts = []
loaded = set()
if scatter:
    if not os.path.isfile(scatter):
        say('DL_LoadScatter failed, ret: S_DL_SCAT_OPEN_FAIL(5010).', 'DLHandle::LoadScatter', 'DLHandle.cpp', 42); leave(-3)
    parts = parse_scatter(scatter)
    if roms:
        if 'rom-list' in refuse:
            say('S_FTHND_ILLEGAL_INDEX(5003)', 'GeneralCommand::LoadRoms', 'GeneralCommand.cpp', 111); leave(-3)
        say('load roms in rom list', 'GeneralCommand::LoadRoms', 'GeneralCommand.cpp', 67)
        for rom in roms:
            if rom.get('enable') == 'true':
                say('fake tool: an enabled image list entry is not something the engine may send'); leave(-3)
    else:
        say('rom list is empty, auto load all roms', 'GeneralCommand::LoadRoms', 'GeneralCommand.cpp', 83)
        missing = [p for p in parts if p.get('is_download') == 'true' and not os.path.isfile(os.path.join(os.path.dirname(scatter), p.get('file_name', '')))]
        if missing and 'autoload-missing' in refuse:
            say('DL_AutoLoad failed, ret: S_DL_LOAD_REGION_NOT_FOUND(5068).', 'DLHandle::AutoLoadRomImages', 'DLHandle.cpp', 32); leave(-3)
        if 'autoload-single' in refuse and len([p for p in parts if p.get('is_download') == 'true']) == 1:
            say('DL_AutoLoad failed, ret: S_DL_LOAD_REGION_NOT_FOUND(5068).', 'DLHandle::AutoLoadRomImages', 'DLHandle.cpp', 32); leave(-3)
        for index, p in enumerate(q for q in parts if q.get('is_download') == 'true'):
            image = os.path.join(os.path.dirname(scatter), p.get('file_name', ''))
            if os.path.isfile(image):
                loaded.add(p.get('partition_name'))
                say('rom list:Index(%d), Enable(1),Path:%s' % (index, image), 'GeneralCommand::LoadRoms', 'GeneralCommand.cpp', 105)
elif 'no-scatter' in refuse:
    say('Get Storage type fail, Please load scatter file first!'); leave(-2)
say('General command exec done!', line=161)
say('Connection create done!', line=176)
# The order the real tool prints these in (Conn/Connection.cpp, Conn/ConnMedia.cpp). The search line
# comes twice: once for the player's first port, once for the agent's high-speed port.
say('Connecting to BROM...', 'Connection::ConnectBROM', 'Connection.cpp', 75)
say('Scanning USB port...', 'ConnMediaUSB::PreConnect', 'ConnMedia.cpp', 55)
say('Search usb, timeout set as %s ms' % connection.get('timeout-count'), 'ConnMediaUSB::Search', 'ConnMedia.cpp', 21)
if fail == 'connect':
    say('SearchUSBPortPool failed!', 'USBSetting::SearchUSBPortPool', 'USBSetting.cpp', 166)
    say('Failed to find USB port', 'ConnMediaUSB::PreConnect', 'ConnMedia.cpp', 77)
    say('Connect BROM failed: S_TIMEOUT(1042)', 'Connection::ConnectBROM', 'Connection.cpp', 102)
    say('Exception: err_code[1042], err_msg[ERROR : S_TIMEOUT (1042) , MSP ERROE CODE : 0x00.]', line=186); leave(1)
say('USB port is obtained. path name(/dev/fake), port name(MediaTek USB Port (COM5))', 'USBSetting::SearchUSBPortPool', 'USBSetting.cpp', 162)
say('USB port detected: /dev/fake', 'ConnMediaUSB::PreConnect', 'ConnMedia.cpp', 71)
say('BROM connected', 'Connection::ConnectBROM', 'Connection.cpp', 85)
say('Downloading & Connecting to DA...', 'Connection::ConnectDA', 'Connection.cpp', 129)
if os.environ.get('FAKE_SP_NEED_PRELOADER') == '1' and 'PRELOADER' not in loaded:
    say('Failed to Connect DA: S_DL_GET_DRAM_SETTING_FAIL(5054)', 'Connection::ConnectDA', 'Connection.cpp', 148)
    say('Exception: err_code[5054], err_msg[ERROR : S_DL_GET_DRAM_SETTING_FAIL (5054) , MSP ERROE CODE : 0x00.]', line=186); leave(1)
say('Switching to USB high speed...', 'ConnMediaUSB::PostConnect', 'ConnMedia.cpp', 93)
say('Scaning DA high speed USB port...', 'ConnMediaUSB::PostConnect', 'ConnMedia.cpp', 129)
say('Search usb, timeout set as %s ms' % connection.get('timeout-count'), 'ConnMediaUSB::Search', 'ConnMedia.cpp', 21)
say('USB port is obtained. path name(/dev/fake-hs), port name(MediaTek DA USB VCOM (COM6))', 'USBSetting::SearchUSBPortPool', 'USBSetting.cpp', 162)
say('DA high speed USB port detected: /dev/fake-hs', 'ConnMediaUSB::PostConnect', 'ConnMedia.cpp', 147)
say('DA Connected', 'Connection::ConnectDA', 'Connection.cpp', 144)

device = os.environ['FAKE_SP_DEVICE']
user_start = num('FAKE_SP_USER_START')
shift = num('FAKE_SP_SHIFT')

if download:
    if not scatter or roms:
        say('fake tool: a download without a scatter and its image'); leave(-3)
    wanted = [p for p in parts if p.get('is_download') == 'true']
    if any(p.get('partition_name') != 'ANDROID' for p in wanted):
        say('fake tool: a download that would write more than ANDROID'); leave(-3)
    pmt = os.environ.get('FAKE_SP_PMT')
    if pmt:
        name, start, size = pmt.split(':')
        for p in parts:
            # As the tool does: addresses count as linear_start_addr, and its log names the partition and both sets of numbers.
            if p['partition_name'] == name and (int(p['linear_start_addr'], 16) != int(start, 16) or int(p['partition_size'], 16) != int(size, 16)):
                say('PMT changed for <%s>: addr<0x%x>-->addr<0x%x>, len<0x%x>-->len<0x%x>' % (name, int(start, 16), int(p['linear_start_addr'], 16), int(size, 16), int(p['partition_size'], 16)), 'APCore::DLOnlyCommand::CheckPMTLayoutChange', 'DLOnlyCommand.cpp', 109)
                say('Exception: err_code[8502], err_msg[PMT changed for the ROM; it must be downloaded.]', line=186); leave(1)
            # As the tool does (seen on a Y2): a pool at an address counted from the end gets the length "end of the storage
            # minus that number", which the player's table never holds; one whose address has its low 16 bits zero is not compared.
            pool = int(p['linear_start_addr'], 16)
            if p['partition_name'] == 'BMTPOOL' and pool & 0xFFFF:
                end = int(start, 16) + int(size, 16) + int(p['partition_size'], 16)
                say('PMT changed for <BMTPOOL>: addr<0x%x>-->addr<0x%x>, len<0x%x>-->len<0x%x>' % (pool, pool, int(p['partition_size'], 16), end - pool), 'APCore::DLOnlyCommand::CheckPMTLayoutChange', 'DLOnlyCommand.cpp', 109)
                say('Exception: err_code[8502], err_msg[PMT changed for the ROM; it must be downloaded.]', line=186); leave(1)
    say('executing DADownloadAll...', 'DADownloadAll::exec', 'DADownloadAll.cpp', 51)
    say('Downloading images...', 'BromDownloadArg::cb_download_flash_init', 'BromDownloadArg.cpp', 124)
    with open(device, 'r+b') as dev:
        for p in wanted:
            image = os.path.join(os.path.dirname(scatter), p['file_name'])
            data = open(image, 'rb').read()
            if len(data) > int(p['partition_size'], 16):
                say('Download failed.', 'DADownloadAll::exec', 'DADownloadAll.cpp', 70)
                say('Exception: err_code[5069], err_msg[S_DL_PC_BL_INVALID_GFH_FILE_INFOR]', line=186); leave(1)
            at = user_start + int(p['physical_start_addr'], 16)
            if fail == 'download':
                dev.seek(at); dev.write(data[:len(data) // 2]); dev.flush()
                say('50% of image data has been sent (1 of 2)', 'BromDownloadArg::cb_download_flash', 'BromDownloadArg.cpp', 147)
                say('Download failed.', 'DADownloadAll::exec', 'DADownloadAll.cpp', 70)
                say('Exception: err_code[4008], err_msg[S_FT_DOWNLOAD_FAIL]', line=186); leave(1)
            dev.seek(at); dev.write(data); dev.flush()
            for pct in (50, 100):
                say('%d%% of image data has been sent (%d of 2)' % (pct, pct // 50), 'BromDownloadArg::cb_download_flash', 'BromDownloadArg.cpp', 147)
    say('download speed: 10.00 M/s', 'DADownloadAll::exec', 'DADownloadAll.cpp', 80)
    say('Download Succeeded.', 'DADownloadAll::exec', 'DADownloadAll.cpp', 82)

if items:
    say('executing Readback command...', 'ReadbackCommand::exec', 'ReadbackCommand.cpp', 34)
    if fail == 'readback':
        say('Readback failed.', 'ReadbackCommand::exec', 'ReadbackCommand.cpp', 50)
        say('Exception: err_code[3149], err_msg[S_DA_SDMMC_READ_FAILED]', line=186); leave(1)
    with open(device, 'rb') as dev:
        for at, item in enumerate(items):
            if int(item.get('readback-index')) != at or item.get('part-id') != '8' or item.get('readback-enable') != 'true':
                say('fake tool: read-back item %d is not shaped as the tool reads it' % at); leave(1)
            start = int(item.get('start-address'), 16)
            length = int(item.get('readback-length'), 16)
            say('Readback inited...', 'BromReadbackArg::cb_readback_init', 'BromReadbackArg.cpp', 60)
            at_file = user_start + start - shift
            before = min(length, max(0, -at_file))
            dev.seek(max(0, at_file))
            data = b'\0' * before + dev.read(length - before)
            data += b'\0' * (length - len(data))
            os.makedirs(os.path.dirname(item.text.strip()), exist_ok=True)
            with open(item.text.strip(), 'wb') as out:
                out.write(data)
            for pct in range(10, 101, 10):
                say('%d%% of data readback to PC (%d of %d)' % (pct, length * pct // 100, length), 'BromReadbackArg::cb_readback_progress', 'BromReadbackArg.cpp', 78)
    say('Readback Succeeded.', 'ReadbackCommand::exec', 'ReadbackCommand.cpp', 44)

if fail == 'after-download':
    leave(3)
say('All command exec done!', line=182)
linger = float(os.environ.get('FAKE_SP_LINGER', '0'))
if linger:
    time.sleep(linger)
leave(1 if fail == 'exit-code' else 0)
PY
