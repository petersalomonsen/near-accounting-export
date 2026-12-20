/**
 * Regenerate the committed compare-sync fixtures from the made-up chain:
 *   npm run build && node dist/test/unit/fixtures/record-compare-fixtures.js
 *
 * Records one sync cycle of test-data/compare-sync/history against
 * fake-chain.ts into test-data/compare-sync/recordings, then replays it into
 * test-data/compare-sync/expected. Run in a fresh process (not inside mocha),
 * so caches warmed by other tests cannot leave requests out of the recording.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { runSyncComparison, REPORT_FILE } from '../../../scripts/compare-sync.js';
import { fakeChainFetch } from './fake-chain.js';

export const FIXTURE_CLOCK_MS = Date.parse('2026-01-02T00:00:00Z');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const base = path.join(root, 'test-data', 'compare-sync');

const recordings = path.join(base, 'recordings');
const expected = path.join(base, 'expected');
fs.rmSync(recordings, { recursive: true, force: true });
fs.rmSync(expected, { recursive: true, force: true });

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-fixtures-'));
const recorded = await runSyncComparison({
    mode: 'record', historyDir: path.join(base, 'history'), recordingsDir: recordings,
    outDir: path.join(scratch, 'out'), upstream: fakeChainFetch(), clockMs: FIXTURE_CLOCK_MS,
});
const replayed = await runSyncComparison({
    mode: 'replay', historyDir: path.join(base, 'history'), recordingsDir: recordings, outDir: expected,
});
fs.rmSync(path.join(expected, REPORT_FILE));
fs.rmSync(scratch, { recursive: true, force: true });
console.log(`recorded ${recorded.requests} requests; replay: ${replayed.misses.length} misses`);
process.exit(replayed.misses.length === 0 ? 0 : 1);
