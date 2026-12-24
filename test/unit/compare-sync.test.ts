import { describe, it } from 'mocha';
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { runSyncComparison, diffOutputDirs, formatDiff, normalizeHistory } from '../../scripts/compare-sync.js';
import { installRecording, requestKey, REQUESTS_FILE as REQUESTS_FILE_NAME } from '../../scripts/network-recording.js';
import { fakeChainFetch, ACCOUNT, FT } from './fixtures/fake-chain.js';

// Everything here runs on the made-up chain in fixtures/fake-chain.ts.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const fixtures = path.join(root, 'test-data', 'compare-sync');
const CLOCK = Date.parse('2026-01-02T00:00:00Z');

function tmp(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'compare-sync-test-'));
}

/** While `fn` runs, any request that reaches the real global fetch fails the test. */
async function withoutNetwork<T>(fn: () => Promise<T>): Promise<T> {
    const before = globalThis.fetch;
    globalThis.fetch = (async (input: any) => {
        throw new Error(`network used in replay: ${String(input)}`);
    }) as typeof fetch;
    try {
        return await fn();
    } finally {
        globalThis.fetch = before;
    }
}

describe('compare-sync harness', function () {
    this.timeout(120000);

    it('record then replay gives the same output, without network in replay', async () => {
        const dir = tmp();
        const history = path.join(fixtures, 'history');
        const recordings = path.join(dir, 'rec');
        const upstream = fakeChainFetch();
        const recorded = await runSyncComparison({
            mode: 'record', historyDir: history, recordingsDir: recordings, outDir: path.join(dir, 'a'), upstream, clockMs: CLOCK,
        });
        assert.ok(recorded.requests > 0 && upstream.log.length === recorded.requests);
        assert.ok(fs.existsSync(path.join(recordings, REQUESTS_FILE_NAME)));

        const replayed = await withoutNetwork(() => runSyncComparison({
            mode: 'replay', historyDir: history, recordingsDir: recordings, outDir: path.join(dir, 'b'),
        }));
        assert.deepEqual(replayed.misses, []);
        const diff = diffOutputDirs(path.join(dir, 'a'), path.join(dir, 'b'));
        assert.ok(diff.identical, formatDiff(diff));

        // The cycle did something: the NEAR send at 100000450 is new.
        const out = JSON.parse(fs.readFileSync(path.join(dir, 'b', `${ACCOUNT}.json`), 'utf8'));
        const input = JSON.parse(fs.readFileSync(path.join(history, `${ACCOUNT}.json`), 'utf8'));
        assert.ok(out.records.length > input.records.length);
        // The input files are untouched.
        assert.equal(input.updatedAt, '2026-01-01T00:00:00.000Z');
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('the committed fixtures replay without misses and give the committed output', async () => {
        const dir = tmp();
        const report = await withoutNetwork(() => runSyncComparison({
            mode: 'replay', historyDir: path.join(fixtures, 'history'), recordingsDir: path.join(fixtures, 'recordings'), outDir: dir,
        }));
        assert.deepEqual(report.misses, []);
        const diff = diffOutputDirs(path.join(fixtures, 'expected'), dir);
        assert.ok(diff.identical,
            'sync output changed on the made-up fixtures. If intended, regenerate with ' +
            '`node dist/test/unit/fixtures/record-compare-fixtures.js`:\n' + formatDiff(diff));
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('a request that was not recorded is an error in replay, and is reported', async () => {
        const dir = tmp();
        const recordings = path.join(dir, 'rec');
        fs.cpSync(path.join(fixtures, 'recordings'), recordings, { recursive: true });
        // Forget every transfers-API answer.
        const file = path.join(recordings, REQUESTS_FILE_NAME);
        const kept = fs.readFileSync(file, 'utf8').split('\n').filter(l => l && !l.includes('/v0/transfers'));
        fs.writeFileSync(file, kept.join('\n') + '\n');

        const report = await withoutNetwork(() => runSyncComparison({
            mode: 'replay', historyDir: path.join(fixtures, 'history'), recordingsDir: recordings, outDir: path.join(dir, 'out'),
        }));
        assert.ok(report.misses.length > 0);
        assert.ok(report.misses.every(m => m.includes('/v0/transfers')), report.misses.join('\n'));

        // At the fetch level: thrown, never an empty answer.
        const session = installRecording({ mode: 'replay', dir: recordings });
        try {
            await assert.rejects(fetch('https://transfers.main.fastnear.com/v0/transfers', { method: 'POST', body: '{}' }), /not in recording/);
        } finally {
            session.restore();
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('replays repeated requests in recorded order', async () => {
        const dir = tmp();
        let n = 0;
        const upstream = (async () => new Response(String(++n))) as unknown as typeof fetch;
        const rec = installRecording({ mode: 'record', dir, upstream });
        try {
            for (let i = 0; i < 2; i++) await fetch('https://example.invalid/head');
        } finally {
            rec.restore();
        }
        const play = installRecording({ mode: 'replay', dir });
        try {
            const answers = [];
            for (let i = 0; i < 3; i++) answers.push(await (await fetch('https://example.invalid/head')).text());
            assert.deepEqual(answers, ['1', '2', '2']);
            assert.equal(play.stats.reused, 1);
        } finally {
            play.restore();
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('request keys ignore the JSON-RPC id, key order and credentials', () => {
        const a = requestKey('post', 'https://rpc.example/?apiKey=secret&b=1', '{"jsonrpc":"2.0","id":7,"method":"block","params":{"finality":"final"}}');
        const b = requestKey('POST', 'https://rpc.example/?b=1', '{"params":{"finality":"final"},"method":"block","id":"x","jsonrpc":"2.0"}');
        assert.equal(a, b);
        assert.ok(!a.includes('secret'));
    });

    it('normalizes away write times and record order', () => {
        const rec = (block: number, token: string) => ({ block_height: block, token_id: token, amount: '1' });
        const a = normalizeHistory({ version: 2, accountId: ACCOUNT, updatedAt: 'x', createdAt: 'y', records: [rec(2, 'near'), rec(1, FT), rec(1, 'near')], metadata: { b: 1, a: 2 } });
        const b = normalizeHistory({ version: 2, accountId: ACCOUNT, updatedAt: 'z', records: [rec(1, 'near'), rec(2, 'near'), rec(1, FT)], metadata: { a: 2, b: 1 } });
        assert.deepEqual(a, b);
        assert.equal(a.updatedAt, undefined);
        assert.deepEqual(a.records.map((r: any) => `${r.token_id}@${r.block_height}`), [`near@1`, `near@2`, `${FT}@1`]);
    });

    it('diff reports a changed, a removed and an added record per account and token', () => {
        const dir = tmp();
        const a = path.join(fixtures, 'expected');
        const b = path.join(dir, 'b');
        fs.cpSync(a, b, { recursive: true });
        const file = path.join(b, `${ACCOUNT}.json`);
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        const ft = data.records.filter((r: any) => r.token_id === FT);
        assert.ok(ft.length >= 2);
        ft[0].balance_after = '999';                                     // changed
        data.records.splice(data.records.indexOf(ft[1]), 1);             // removed
        data.records.push({ ...ft[0], block_height: 100_000_499, tx_hash: 'FakeNewTx', balance_after: '1' }); // added
        data.metadata.lastBlock = 1;
        fs.writeFileSync(file, JSON.stringify(data));

        const diff = diffOutputDirs(a, b);
        assert.equal(diff.identical, false);
        assert.equal(diff.accounts.length, 1);
        const acc = diff.accounts[0]!;
        assert.equal(acc.accountId, ACCOUNT);
        assert.deepEqual(Object.keys(acc.fields), ['metadata.lastBlock']);
        assert.equal(acc.tokens.length, 1);
        const t = acc.tokens[0]!;
        assert.equal(t.token_id, FT);
        assert.equal(t.changed.length, 1);
        assert.deepEqual(Object.keys(t.changed[0]!.fields), ['balance_after']);
        assert.equal(t.onlyInA.length, 1);
        assert.equal(t.onlyInB.length, 1);
        assert.equal(t.onlyInB[0].tx_hash, 'FakeNewTx');
        const text = formatDiff(diff);
        assert.match(text, new RegExp(`${FT}: 1 only in A, 1 only in B, 1 changed`));

        // An account present on one side only.
        fs.rmSync(path.join(b, 'incomplete.near.json'));
        assert.ok(diffOutputDirs(a, b).accounts.some(x => x.accountId === 'incomplete.near' && x.missingIn === 'b'));
        assert.ok(diffOutputDirs(a, a).identical);
        fs.rmSync(dir, { recursive: true, force: true });
    });
});
