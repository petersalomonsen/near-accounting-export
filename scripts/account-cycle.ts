/**
 * One sync cycle for one account: the fixed sequence of steps the background
 * worker (api-server.ts startWorker) runs every time an account is due.
 *
 * Kept in its own module so the worker and the comparison harness
 * (compare-sync.ts) run exactly the same steps.
 */

import { getAccountHistory, reEnrichFTBalances } from './get-account-history.js';
import { callViewFunction, getCurrentBlockHeight, getBlockTimestamp } from './rpc.js';
import { repairPoolRecordsAgainstChain } from './staking-truth.js';
import { syncFtTransfersForAccount } from './transfers-sync.js';
import { syncNearLedgerForAccount } from './near-tx-ledger.js';

export interface AccountCycleOptions {
    /** history.metadata.historyComplete as read before the cycle started */
    historyComplete: boolean;
    /** maxTransactions for the forward/backward getAccountHistory runs */
    batchSize: number;
    /** maxEpochsToCheck for the forward/backward getAccountHistory runs */
    maxEpochsToCheck: number;
    /** Checked between steps; when it returns true the remaining steps are skipped */
    isShuttingDown?: () => boolean;
}

export interface AccountCycleResult {
    forward: boolean;
    backward: boolean;
}

/**
 * Run every sync step once for `accountId`, reading and writing `outputFile`.
 * Each step catches and logs its own errors, so one failing step does not
 * stop the others.
 */
export async function runAccountSyncCycle(
    accountId: string,
    outputFile: string,
    { historyComplete, batchSize, maxEpochsToCheck, isShuttingDown = () => false }: AccountCycleOptions
): Promise<AccountCycleResult> {
    const result: AccountCycleResult = { backward: false, forward: false };
    try {
        // ALWAYS search forward FIRST to get latest data (priority: freshness over completeness)
        console.log(`[${accountId}] Searching forward (checking for new transactions)`);
        result.forward = true;

        try {
            await getAccountHistory({
                accountId,
                outputFile,
                direction: 'forward',
                maxTransactions: batchSize,
                maxEpochsToCheck
            });
        } catch (error) {
            console.error(`[${accountId}] Forward search failed:`, error);
        }

        // Authoritative FT + NEAR Intents records from the FastNear
        // Transfers API. Runs every cycle: it reports each transfer at its
        // real settlement block with start/end-of-block balances, capturing
        // multi-hop transfers the block-sampling path misses — FT claims
        // and intents deposits (see transfers-sync.ts). Incremental after
        // the latest stored owned block.
        try {
            // Tail reconciliation against live ft_balance_of catches
            // non-transfer disposals (burns/redemptions, e.g. stNEAR
            // unstake via meta-pool) that leave no ft_transfer and so end
            // the ledger at a stale balance. Only for complete accounts:
            // incomplete ones are still being backfilled (probing would
            // fight the in-progress ledger and waste RPC). One head-block
            // lookup per account per cycle; one ft_balance_of per owned FT
            // token whose tail differs from chain.
            let reconcile;
            if (historyComplete) {
                try {
                    const head = await getCurrentBlockHeight();
                    const headTs = await getBlockTimestamp(head);
                    reconcile = {
                        probe: (tokenId: string, acct: string, block: number) =>
                            callViewFunction(tokenId, 'ft_balance_of', { account_id: acct }, block),
                        // Every intents balance in one call: a token
                        // whose last transfer was missed leaves no gap,
                        // only a tail that disagrees with intents.near.
                        intentsBalances: async (acct: string, tokenIds: string[], block: number) =>
                            (await callViewFunction('intents.near', 'mt_batch_balance_of', { account_id: acct, token_ids: tokenIds }, block) as unknown as string[]),
                        block: head,
                        timestamp: headTs ? new Date(Math.floor(headTs / 1_000_000)).toISOString() : null,
                        // Date corrections at the block where the balance
                        // actually moved (bisection over archival
                        // ft_balance_of — the default RPC endpoint is
                        // archival) so realizations land on the right day,
                        // not the detection day. Falls back to head-
                        // stamping inside the reconciler if archival
                        // probes fail.
                        locate: {
                            timestampOf: async (block: number) => {
                                const ts = await getBlockTimestamp(block);
                                return ts ? new Date(Math.floor(ts / 1_000_000)).toISOString() : null;
                            },
                        },
                    };
                } catch (e) {
                    console.error(`[${accountId}] Reconcile head lookup failed:`, e);
                }
            }
            const txSync = await syncFtTransfersForAccount(accountId, outputFile, { reconcile });
            if (txSync.changed) {
                console.log(`[${accountId}] Transfers sync: +${txSync.fetched} fetched, ${txSync.gaps.length} gap(s), ${txSync.filled} filled, ${txSync.reconciled} tail-reconciled${txSync.backfilled ? ' (backfill)' : ''}`);
            }
            // Never let these fail silently: an unprobed tail reads as
            // "reconciled" when it wasn't (retries next cycle), and a
            // dating fallback books the disposal at detection time.
            if (txSync.reconcileProbeFailures.length > 0) {
                console.warn(`[${accountId}] Tail probe failed (tail NOT verified, retrying next cycle): ${txSync.reconcileProbeFailures.join(', ')}`);
            }
            if (txSync.reconcileDatingFallbacks.length > 0) {
                console.warn(`[${accountId}] Correction dating failed (head-stamped instead): ${txSync.reconcileDatingFallbacks.join(', ')}`);
            }
        } catch (error) {
            console.error(`[${accountId}] Transfers sync failed:`, error);
        }
        // Pool records near a principal move, checked against the pool
        // itself; a sample that reports a transition the pool never
        // made would be read downstream as staking income.
        try {
            const truth = await repairPoolRecordsAgainstChain(accountId, outputFile);
            if (truth.removed.length > 0) {
                console.log(`[${accountId}] Pool records vs chain: dropped ${truth.removed.length} of ${truth.checked} checked (${truth.reads} reads): ${truth.removed.map(r => `${r.token_id}@${r.block_height}`).join(', ')}`);
            }
        } catch (error) {
            console.error(`[${accountId}] Pool record check failed:`, error);
        }

        // Skip backward search if shutting down
        if (isShuttingDown()) {
            return result;
        }

        // For incomplete accounts, rebuild the NEAR ledger from the tx index
        // (one bounded, on-chain-accurate pass) and mark complete. This both
        // recovers missing history and STOPS the recurring backward binary
        // search — the steady-state RPC hotspot.
        let nowComplete = historyComplete;
        if (!historyComplete) {
            try {
                const nearSync = await syncNearLedgerForAccount(accountId, outputFile);
                if (nearSync.changed) {
                    nowComplete = true;
                    console.log(`[${accountId}] NEAR ledger rebuilt from tx index: ${nearSync.nearRecords} records, ${nearSync.rpcReads} reads — marked complete`);
                }
            } catch (error) {
                console.error(`[${accountId}] NEAR ledger sync failed:`, error);
            }
        }

        // Then do incremental backward search if history is still not complete
        if (!nowComplete) {
            console.log(`[${accountId}] Searching backward (incremental - history incomplete)`);
            result.backward = true;

            try {
                await getAccountHistory({
                    accountId,
                    outputFile,
                    direction: 'backward',
                    maxTransactions: batchSize,
                    maxEpochsToCheck
                });
            } catch (error) {
                console.error(`[${accountId}] Backward search failed:`, error);
            }
        }

        // Skip FT re-enrichment if shutting down
        if (isShuttingDown()) {
            return result;
        }

        // Re-enrich FT balances for entries that have FT transfers but missing FT balance snapshots
        // This fixes entries created before FT balance enrichment was implemented
        try {
            await reEnrichFTBalances(accountId, outputFile, batchSize);
        } catch (error) {
            console.error(`[${accountId}] FT re-enrichment failed:`, error);
        }
    } catch (error) {
        console.error(`[${accountId}] Error processing account cycle:`, error);
    }
    return result;
}
