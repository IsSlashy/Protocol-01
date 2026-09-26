/**
 * node --test scripts/bench/env.test.mts
 *
 * The pure parts of the run environment record. Nothing here spawns
 * PowerShell: the command strings are inspected as text and the parsers are
 * fed fixed JSON.
 *
 *   - The OS architecture is never read from Win32_OperatingSystem.OSArchitecture
 *     (WMI localises it, and the French answer reads as a figure to the
 *     security-levels prose gate); the .NET RuntimeInformation enum name is used
 *     instead (see the comment in env.mts).
 *   - The machine health record (free RAM, commit headroom, WHEA events of the
 *     last 24 h, application crashes of the last hour) is parsed from one JSON
 *     answer; KB become bytes, a missing WHEA count is 0, unreadable output is
 *     an error and never a number.
 *   - Crash events keep only time, id, provider, the faulting process file name
 *     and the exception code: no message text reaches a manifest.
 *   - The WMI inventory is retried once; the retry is recorded.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  windowsInventoryScript, machineHealthScript, crashEventsScript,
  parseHealthJson, parseCrashEventsJson, inventoryWithRetry, porcelainList,
} from './env.mts';

test('the inventory never selects Win32_OperatingSystem.OSArchitecture; it reads RuntimeInformation', () => {
  const ps = windowsInventoryScript();
  assert.match(ps, /RuntimeInformation/);
  const sel = /Win32_OperatingSystem \| Select-Object ([^;]*);/.exec(ps);
  assert.ok(sel, 'no Win32_OperatingSystem select in the inventory');
  assert.equal(sel[1].trim(), 'Caption,Version,BuildNumber');
  assert.doesNotMatch(ps.replace(/RuntimeInformation\]::OSArchitecture/g, ''), /OSArchitecture/);
  assert.match(ps, /PROCESSOR_ARCHITECTURE/);
  assert.match(ps, /os_architecture=\$a/);
});

test('the health and crash-event scripts only read', () => {
  for (const ps of [machineHealthScript(), crashEventsScript('2026-09-23T05:14:34.000Z', '2026-09-23T06:14:34.000Z')]) {
    assert.doesNotMatch(ps, /\b(Set|Remove|Clear|New|Stop|Start|Restart|Write|Limit)-[A-Z]/, ps);
    assert.doesNotMatch(ps, /wevtutil|Message/, ps);
  }
  const h = machineHealthScript();
  assert.match(h, /Microsoft-Windows-WHEA-Logger/);
  assert.match(h, /18,\s*19,\s*47/);
  assert.match(h, /AddHours\(-24\)/);
  assert.match(h, /AddHours\(-1\)/);
  const c = crashEventsScript('2026-09-23T05:14:34.000Z', '2026-09-23T06:14:34.000Z');
  assert.match(c, /1000,\s*1001,\s*1026/);
  assert.match(c, /2026-09-23T05:14:34\.000Z/);
  assert.match(c, /2026-09-23T06:14:34\.000Z/);
});

test('the crash-event window refuses anything but ISO timestamps (no injection into PowerShell)', () => {
  assert.throws(() => crashEventsScript("2026-09-23'; Remove-Item x; '", '2026-09-23T06:14:34.000Z'));
});

test('parseHealthJson: KB become bytes, commit_free is FreeVirtualMemory, commit_limit TotalVirtualMemorySize', () => {
  const h = parseHealthJson(JSON.stringify({
    os: { FreePhysicalMemory: 4_101_562, TotalVirtualMemorySize: 80_000_000, FreeVirtualMemory: 12_402_343 },
    whea: { id18: 0, id19: 2, id47: 1 },
    app_errors_1h: 3,
  }));
  assert.equal(h.free_phys_bytes, 4_101_562 * 1024);
  assert.equal(h.commit_free_bytes, 12_402_343 * 1024);
  assert.equal(h.commit_limit_bytes, 80_000_000 * 1024);
  assert.deepEqual(h.whea_24h, { id18: 0, id19: 2, id47: 1 });
  assert.equal(h.app_errors_1h, 3);
  assert.equal(h.error, undefined);
});

test('parseHealthJson: no WHEA event is 0, not an error; a failed WHEA query is null', () => {
  const os = { FreePhysicalMemory: 20_000_000, TotalVirtualMemorySize: 80_000_000, FreeVirtualMemory: 40_000_000 };
  const none = parseHealthJson(JSON.stringify({ os, whea: {}, app_errors_1h: 0 }));
  assert.deepEqual(none.whea_24h, { id18: 0, id19: 0, id47: 0 });
  assert.equal(none.error, undefined);
  const absent = parseHealthJson(JSON.stringify({ os, app_errors_1h: 0 }));
  assert.deepEqual(absent.whea_24h, { id18: 0, id19: 0, id47: 0 });
  const failed = parseHealthJson(JSON.stringify({ os, whea: null, app_errors_1h: null }));
  assert.equal(failed.whea_24h, null);
  assert.equal(failed.app_errors_1h, null);
});

test('parseHealthJson: garbage is an error with every value null, never a throw', () => {
  for (const text of ['', 'not json', '[]', 'null', '{"os":{"FreePhysicalMemory":"lots"}}']) {
    const h = parseHealthJson(text);
    assert.equal(typeof h.error, 'string', text);
    if (text !== '{"os":{"FreePhysicalMemory":"lots"}}') {
      assert.deepEqual(
        [h.free_phys_bytes, h.commit_free_bytes, h.commit_limit_bytes, h.whea_24h, h.app_errors_1h],
        [null, null, null, null, null],
        text,
      );
    } else {
      assert.equal(h.free_phys_bytes, null);
    }
  }
});

test('parseCrashEventsJson keeps only time, id, provider, process file name and code', () => {
  const text = JSON.stringify([
    {
      time: '2026-09-23T05:52:10.1234567Z', id: 1000, provider: 'Application Error',
      process: 'C:\\Users\\someone\\AppData\\node.exe', code: 'c0000005',
      message: 'Faulting application name: node.exe ...', user: 'someone', path: 'C:\\Users\\someone',
    },
    { time: '2026-09-23T05:53:00Z', id: 1026, provider: '.NET Runtime', process: null, code: null, message: 'x' },
  ]);
  const r = parseCrashEventsJson(text);
  assert.ok(Array.isArray(r));
  assert.deepEqual(r, [
    { time: '2026-09-23T05:52:10.1234567Z', id: 1000, provider: 'Application Error', process: 'node.exe', code: '0xC0000005' },
    { time: '2026-09-23T05:53:00Z', id: 1026, provider: '.NET Runtime', process: null, code: null },
  ]);
  for (const e of r) assert.deepEqual(Object.keys(e).sort(), ['code', 'id', 'process', 'provider', 'time']);
});

test('parseCrashEventsJson: one object (PowerShell unrolls a single event) and none are read; garbage is an error', () => {
  const one = parseCrashEventsJson(JSON.stringify({ time: 't', id: 1001, provider: 'Windows Error Reporting', process: 'node.exe', code: '0xc0000409' }));
  assert.deepEqual(one, [{ time: 't', id: 1001, provider: 'Windows Error Reporting', process: 'node.exe', code: '0xC0000409' }]);
  assert.deepEqual(parseCrashEventsJson(''), []);
  assert.deepEqual(parseCrashEventsJson('[]'), []);
  const bad = parseCrashEventsJson('not json');
  assert.ok(!Array.isArray(bad) && typeof bad.error === 'string');
});

test('the WMI inventory is retried once after 2 s and the retry is recorded', () => {
  const waits: number[] = [];
  const sleep = (ms: number) => { waits.push(ms); };
  const ok = '{"cpu":{"Name":"X"}}';

  let calls = 0;
  assert.deepEqual(inventoryWithRetry(() => { calls++; return ok; }, sleep), { cpu: { Name: 'X' }, retries: 0 });
  assert.equal(calls, 1);
  assert.deepEqual(waits, []);

  const answers = ['', ok];
  assert.deepEqual(inventoryWithRetry(() => answers.shift() ?? '', sleep), { cpu: { Name: 'X' }, retries: 1 });
  assert.deepEqual(waits, [2000]);

  calls = 0;
  const failed = inventoryWithRetry(() => { calls++; return 'garbage'; }, sleep);
  assert.equal(calls, 2, 'one retry, not more');
  assert.equal(failed.error, 'WMI query failed');
  assert.equal(failed.retries, 1);
});

test('tracked_files_modified_list is the porcelain lines; the count stays the line count', () => {
  assert.deepEqual(porcelainList(''), []);
  assert.deepEqual(
    porcelainList(' M apps/web/lib/privacy/pool/stark.ts\n D tests/zk-e2e.test.ts\r\n M package.json'),
    [' M apps/web/lib/privacy/pool/stark.ts', ' D tests/zk-e2e.test.ts', ' M package.json'],
  );
});
