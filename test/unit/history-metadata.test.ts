import { describe, it } from 'mocha';
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadExistingHistory, saveHistory } from '../../scripts/get-account-history.js';

// The forward pass loads and saves the history file every cycle, before the
// transfers sync and the staking check read it. What those steps remember in
// the metadata must survive that round trip, or every "only once" check and
// every repair backoff starts over on each sync.
describe('history file metadata', function () {
    it('survives a load and save by the balance tracker', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-metadata-'));
        const file = path.join(dir, 'acct.json');
        const remembered = {
            ftBackfillVersion: 6,
            nearGapAttempts: { '100-200': { tries: 2, nextAfterMs: 1234 } },
            openingChecked: ['token.example.near'],
            intentsTailChecked: { 'nep141:token.example.near': '500>0' },
            poolTruthCheckedUpTo: 300,
        };
        fs.writeFileSync(file, JSON.stringify({
            version: 2,
            accountId: 'acct.near',
            records: [{ block_height: 150, block_timestamp: '2026-01-01T00:00:00.000Z', tx_hash: 'tx', tx_block: null, signer_id: null, receiver_id: null, predecessor_id: null, token_id: 'near', receipt_id: null, counterparty: null, amount: '-1', balance_before: '2', balance_after: '1' }],
            metadata: { firstBlock: 150, lastBlock: 150, totalRecords: 1, historyComplete: true, ...remembered },
        }));

        const history = loadExistingHistory(file)!;
        saveHistory(file, history);

        const written = JSON.parse(fs.readFileSync(file, 'utf-8'));
        for (const [key, value] of Object.entries(remembered)) {
            assert.deepEqual(written.metadata[key], value, `${key} kept`);
        }
        assert.equal(written.metadata.historyComplete, true);
        assert.equal(written.metadata.lastBlock, 150);
        assert.ok(!('totalTransactions' in written.metadata), 'the in-memory count is not stored');
        fs.rmSync(dir, { recursive: true, force: true });
    });
});
