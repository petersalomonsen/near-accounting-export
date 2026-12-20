#!/usr/bin/env node
// Main script for getting NEAR account accounting history
// Saves history to a JSON file and supports continuing from existing data

import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

// Load environment variables from .env file
dotenv.config();

import {
    getCurrentBlockHeight,
    setStopSignal,
    getStopSignal,
    fetchNeardataBlock,
    fetchBlockData,
    getBlockTimestamp,
    callViewFunction
} from './rpc.js';
import {
    findLatestBalanceChangingBlock,
    findBalanceChangingTransaction, settleBlockFor, RECEIPT_SETTLE_WINDOW,
    clearBalanceCache,
    getBalanceChangesAtBlock,
    accountExistsAtBlock,
    getStakingPoolBalances,
    findStakingBalanceChanges,
    getAllBalances,
    enrichBalanceSnapshot,
    detectBalanceChanges,
    normalizeBalanceSnapshots,
    isStakingPool,
    EPOCH_LENGTH,
    WEEKLY_SNAPSHOT_INTERVAL,
    filterRecordsByToken
} from './balance-tracker.js';
import {
    getAllTransactionBlocks,
    isNearBlocksAvailable
} from './nearblocks-api.js';
import {
    getAllIntentsTransactionBlocks,
    isIntentsExplorerAvailable
} from './intents-explorer-api.js';
import {
    getAllPikespeakTransactionBlocks,
    isPikespeakAvailable
} from './pikespeak-api.js';
import {
    getAllFastNearTxTransactionBlocks,
    isFastNearTxAvailable
} from './fastnear-tx-api.js';
import { getContractType } from './contract-type.js';
import {
    detectGaps,
    detectGapsV2,
    type Gap,
    type GapAnalysis,
    type GapAnalysisV2,
    type TokenGap
} from './gap-detection.js';
import type { BalanceSnapshot, BalanceChanges, TransactionInfo, TransferDetail, BalanceChangeRecord } from './balance-tracker.js';
import { createBalanceChangeRecords, detectTokenGaps } from './balance-tracker.js';
import type { TransactionBlock } from './nearblocks-api.js';
import type { IntentsTransactionBlock } from './intents-explorer-api.js';
import type { PikespeakTransactionBlock } from './pikespeak-api.js';

// Types
interface VerificationError {
    type: string;
    token?: string;
    expected: string;
    actual: string;
    message: string;
}

interface VerificationResult {
    valid: boolean;
    errors: VerificationError[];
}

export interface TransactionEntry {
    block: number;
    transactionBlock?: number | null;  // Block where transaction was submitted (may be null for synthetic entries or older data)
    timestamp: number | null;
    transactionHashes: string[];
    transactions: any[];
    transfers?: TransferDetail[];  // Detailed transfer information with counterparties
    balanceBefore?: BalanceSnapshot;
    balanceAfter?: BalanceSnapshot;
    changes: {
        nearChanged: boolean;
        nearDiff?: string;
        tokensChanged: Record<string, { start: string; end: string; diff: string }>;
        intentsChanged: Record<string, { start: string; end: string; diff: string }>;
        stakingChanged?: Record<string, { start: string; end: string; diff: string }>;
    };
    // verificationWithNext removed - gap detection is computed on-demand using gap-detection module
}

// V1 format (legacy) - kept for backward compatibility during migration
interface AccountHistoryV1 {
    accountId: string;
    createdAt: string;
    updatedAt: string;
    transactions: TransactionEntry[];
    stakingPools?: string[];
    metadata: {
        firstBlock: number | null;
        lastBlock: number | null;
        totalTransactions: number;
        historyComplete?: boolean;
    };
}

// V2 format (new flat format)
interface AccountHistoryV2 {
    version: 2;
    accountId: string;
    createdAt: string;
    updatedAt: string;
    records: BalanceChangeRecord[];
    stakingPools?: string[];
    discoveredFtContracts?: string[];
    metadata: {
        firstBlock: number | null;
        lastBlock: number | null;
        totalRecords: number;
        historyComplete?: boolean;
        // Owned by the transfers-API sync (transfers-sync.ts). Must round-trip
        // through load/save here, or it gets wiped each cycle and the account
        // re-runs a full transfers backfill forever.
        ftBackfillVersion?: number;
        nearGapAttempts?: Record<string, { tries: number; nextAfterMs: number }>;
        poolTruthCheckedUpTo?: number;
        openingChecked?: string[];
        intentsTailChecked?: Record<string, string>;
    };
}

// Internal working format during sync (combines V1 structure with V2 records)
interface AccountHistory {
    accountId: string;
    createdAt: string;
    updatedAt: string;
    transactions: TransactionEntry[];  // Used during sync for block-level operations
    records?: BalanceChangeRecord[];    // V2 records (populated on save/load)
    stakingPools?: string[];
    discoveredFtContracts?: string[];   // Dual-interface contracts tracked as FTs (e.g. meta-pool.near)
    metadata: {
        firstBlock: number | null;
        lastBlock: number | null;
        totalTransactions: number;
        totalRecords?: number;
        historyComplete?: boolean;
        ftBackfillVersion?: number;  // preserved for transfers-sync (see V2 type)
        nearGapAttempts?: Record<string, { tries: number; nextAfterMs: number }>;
        poolTruthCheckedUpTo?: number;
        openingChecked?: string[];
        intentsTailChecked?: Record<string, string>;
    };
}

/**
 * Check if data is V2 format
 */
function isV2Format(data: any): data is AccountHistoryV2 {
    return data.version === 2 && Array.isArray(data.records);
}

/**
 * Convert V1 TransactionEntry[] to V2 BalanceChangeRecord[]
 */
function convertToRecords(transactions: TransactionEntry[]): BalanceChangeRecord[] {
    const allRecords: BalanceChangeRecord[] = [];

    for (const entry of transactions) {
        const changes: BalanceChanges = {
            hasChanges: entry.changes.nearChanged ||
                Object.keys(entry.changes.tokensChanged || {}).length > 0 ||
                Object.keys(entry.changes.intentsChanged || {}).length > 0 ||
                Object.keys(entry.changes.stakingChanged || {}).length > 0,
            nearChanged: entry.changes.nearChanged,
            nearDiff: entry.changes.nearDiff,
            tokensChanged: entry.changes.tokensChanged || {},
            intentsChanged: entry.changes.intentsChanged || {},
            stakingChanged: entry.changes.stakingChanged,
            startBalance: entry.balanceBefore,
            endBalance: entry.balanceAfter
        };

        const records = createBalanceChangeRecords(
            entry.block,
            entry.timestamp,
            changes,
            entry.transfers,
            entry.transactionHashes
        );
        allRecords.push(...records);
    }

    // Sort by block height descending
    allRecords.sort((a, b) => b.block_height - a.block_height);
    return allRecords;
}

// Re-export the types for external use
export type { AccountHistory, AccountHistoryV2 };

interface GetAccountHistoryOptions {
    accountId: string;
    outputFile: string;
    direction?: 'forward' | 'backward';
    maxTransactions?: number;
    startBlock?: number;
    endBlock?: number;
    stakingOnly?: boolean;
    maxEpochsToCheck?: number;  // Max staking epochs to check per call (for incremental sync)
}

interface ParsedArgs {
    accountId: string | null;
    outputFile: string | null;
    direction: 'forward' | 'backward';
    maxTransactions: number;
    startBlock: number | null;
    endBlock: number | null;
    verify: boolean;
    fillGapsOnly: boolean;
    enrich: boolean;
    stakingOnly: boolean;
    help: boolean;
}

interface VerificationResults {
    valid: boolean;
    totalTransactions: number;
    verifiedCount: number;
    errorCount: number;
    errors: Array<{
        previousBlock: number;
        currentBlock: number;
        errors: VerificationError[];
    }>;
    error?: string;
}

/**
 * Load existing accounting history from file
 * Supports both V1 (legacy) and V2 formats
 * V2 is converted to internal working format
 */
export function loadExistingHistory(filePath: string): AccountHistory | null {
    try {
        if (fs.existsSync(filePath)) {
            const data = fs.readFileSync(filePath, 'utf-8');
            const parsed = JSON.parse(data);

            // If V2 format, we only work with records (no transactions needed internally)
            if (isV2Format(parsed)) {
                // V2 format - convert to working format
                // Note: During sync, we need transactions for block-level gap filling
                // For V2 files, we start fresh with transactions and merge records on save
                return {
                    accountId: parsed.accountId,
                    createdAt: parsed.createdAt,
                    updatedAt: parsed.updatedAt,
                    transactions: [], // V2 doesn't have transactions, start fresh
                    records: parsed.records,
                    stakingPools: parsed.stakingPools,
                    discoveredFtContracts: parsed.discoveredFtContracts,
                    metadata: {
                        // Everything else the file's metadata holds belongs to
                        // other steps of the cycle (transfers-sync, staking-truth):
                        // carried through untouched, so saving here does not
                        // erase what they remember between cycles.
                        ...parsed.metadata,
                        ftBackfillVersion: parsed.metadata.ftBackfillVersion,
                        firstBlock: parsed.metadata.firstBlock,
                        lastBlock: parsed.metadata.lastBlock,
                        totalTransactions: 0,
                        totalRecords: parsed.metadata.totalRecords,
                        historyComplete: parsed.metadata.historyComplete
                    }
                };
            }

            // V1 format - use as-is (internal format matches V1)
            return parsed;
        }
    } catch (error: any) {
        console.error(`Error loading existing history from ${filePath}:`, error.message);
    }
    return null;
}

/** The history's metadata as stored in a V2 file: without the in-memory transaction count. */
function savedMetadata(metadata: AccountHistory['metadata']): Omit<AccountHistory['metadata'], 'totalTransactions'> {
    const { totalTransactions: _inMemoryOnly, ...stored } = metadata;
    return stored;
}

/**
 * Save accounting history to file in V2 format
 * Converts transactions to records and saves as V2
 */
export function saveHistory(filePath: string, history: AccountHistory): void {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }

    // Convert transactions to records (only if transactions exist)
    const newRecords = history.transactions && history.transactions.length > 0
        ? convertToRecords(history.transactions)
        : [];

    // Merge with existing records (if any) and deduplicate
    const existingRecords = history.records || [];
    const allRecords = mergeAndDeduplicateRecords(existingRecords, newRecords);

    // Calculate block range from records
    let firstBlock: number | null = null;
    let lastBlock: number | null = null;
    if (allRecords.length > 0) {
        const blocks = allRecords.map(r => r.block_height);
        firstBlock = Math.min(...blocks);
        lastBlock = Math.max(...blocks);
    }

    // Create V2 output
    const v2History: AccountHistoryV2 = {
        version: 2,
        accountId: history.accountId,
        createdAt: history.createdAt,
        updatedAt: history.updatedAt,
        records: allRecords,
        stakingPools: history.stakingPools,
        discoveredFtContracts: history.discoveredFtContracts,
        metadata: {
            // Keep what other steps of the cycle remember in the file's metadata
            // (ftBackfillVersion, nearGapAttempts, openingChecked,
            // intentsTailChecked, poolTruthCheckedUpTo, ...). Saving only the
            // fields this module computes erased them every cycle, so "once"
            // checks and repair backoff ran again on every sync.
            ...savedMetadata(history.metadata),
            firstBlock,
            lastBlock,
            totalRecords: allRecords.length,
            historyComplete: history.metadata.historyComplete,
        }
    };

    fs.writeFileSync(filePath, JSON.stringify(v2History, null, 2));
}

/**
 * Update and persist V2 records after a repair/fill operation.
 * Sorts records descending by block_height, updates metadata counts and timestamp, then saves.
 */
function saveHistoryAfterRepair(history: AccountHistory, outputFile: string): void {
    if (history.records) {
        history.records.sort((a, b) => b.block_height - a.block_height);
    }
    history.updatedAt = new Date().toISOString();
    if (history.metadata) {
        history.metadata.totalRecords = history.records?.length;
    }
    saveHistory(outputFile, history);
}

/**
 * Merge records and remove duplicates
 * Records are deduplicated by (block_height, token_id, tx_hash)
 */
function mergeAndDeduplicateRecords(
    existing: BalanceChangeRecord[],
    newRecords: BalanceChangeRecord[]
): BalanceChangeRecord[] {
    const seen = new Map<string, BalanceChangeRecord>();

    // Add existing records first
    for (const record of existing) {
        const key = `${record.block_height}:${record.token_id}:${record.tx_hash || ''}`;
        seen.set(key, record);
    }

    // Add/update with new records
    for (const record of newRecords) {
        const key = `${record.block_height}:${record.token_id}:${record.tx_hash || ''}`;
        seen.set(key, record);
    }

    // Sort by block height descending
    return Array.from(seen.values()).sort((a, b) => b.block_height - a.block_height);
}

/**
 * Discover staking pools and their active ranges from V2 records.
 * Sources (in order of priority):
 * 1. Staking pool records (token_id matches pool pattern) — direct pool balance history
 * 2. NEAR records with staking pool counterparties — deposit/withdrawal transfers
 * 3. history.stakingPools array — fallback from stored metadata
 * 4. WASM export inspection — counterparties not matched by regex are checked via getContractType()
 *    Dual-interface contracts (staking + FT, e.g. meta-pool.near) are tracked as FTs, not staking pools.
 */
interface StakingPoolRange {
    pool: string;
    firstDepositBlock: number;
    lastWithdrawalBlock: number | null; // null if still has balance
}

interface DiscoveryResult {
    stakingPools: StakingPoolRange[];
    discoveredFtContracts: string[];  // Dual-interface contracts tracked as FTs
}

async function discoverStakingPoolsWithRanges(history: AccountHistory): Promise<DiscoveryResult> {
    const poolData = new Map<string, { firstBlock: number, lastBlock: number, lastWithdrawalBlock: number | null }>();
    const records = history.records || [];

    // Source 1: Staking pool records (token_id is a staking pool)
    for (const record of records) {
        if (!isStakingPool(record.token_id)) continue;
        const pool = record.token_id;

        if (!poolData.has(pool)) {
            poolData.set(pool, { firstBlock: record.block_height, lastBlock: record.block_height, lastWithdrawalBlock: null });
        }
        const data = poolData.get(pool)!;
        data.firstBlock = Math.min(data.firstBlock, record.block_height);
        data.lastBlock = Math.max(data.lastBlock, record.block_height);
    }

    // Source 2: NEAR records with staking pool counterparties (regex match)
    for (const record of records) {
        if (record.token_id !== 'near' || !record.counterparty) continue;
        if (!isStakingPool(record.counterparty)) continue;
        const pool = record.counterparty;

        if (!poolData.has(pool)) {
            poolData.set(pool, { firstBlock: record.block_height, lastBlock: record.block_height, lastWithdrawalBlock: null });
        }
        const data = poolData.get(pool)!;
        data.firstBlock = Math.min(data.firstBlock, record.block_height);
        data.lastBlock = Math.max(data.lastBlock, record.block_height);

        // Positive NEAR amount from a pool = withdrawal (incoming NEAR)
        if (BigInt(record.amount) > 0n) {
            data.lastWithdrawalBlock = data.lastWithdrawalBlock
                ? Math.max(data.lastWithdrawalBlock, record.block_height)
                : record.block_height;
        }
    }

    // Source 3: Fallback to stakingPools array from history metadata
    if (poolData.size === 0 && history.stakingPools && history.stakingPools.length > 0) {
        for (const pool of history.stakingPools) {
            const poolRecords = records.filter(r => r.token_id === pool);
            if (poolRecords.length > 0) {
                const blocks = poolRecords.map(r => r.block_height);
                poolData.set(pool, {
                    firstBlock: Math.min(...blocks),
                    lastBlock: Math.max(...blocks),
                    lastWithdrawalBlock: null
                });
            }
        }
    }

    // Source 4: WASM export inspection for NEAR transfer counterparties not matched by regex
    // Skip well-known non-contract accounts
    const skipAccounts = new Set(['system', 'near', 'aurora']);
    const uncheckedCounterparties = new Set<string>();
    for (const record of records) {
        if (record.token_id !== 'near' || !record.counterparty) continue;
        if (isStakingPool(record.counterparty)) continue; // Already handled by Source 2
        if (poolData.has(record.counterparty)) continue;  // Already discovered
        if (skipAccounts.has(record.counterparty)) continue;
        uncheckedCounterparties.add(record.counterparty);
    }

    const discoveredFtContracts: string[] = [];

    if (uncheckedCounterparties.size > 0) {
        console.log(`  Checking ${uncheckedCounterparties.size} NEAR transfer counterparties via WASM inspection...`);
        let rateLimited = false;
        for (const counterparty of uncheckedCounterparties) {
            if (getStopSignal() || rateLimited) break;
            try {
                const contractType = await getContractType(counterparty);
                if (contractType.isStakingPool && contractType.isFungibleToken) {
                    // Dual-interface (e.g. meta-pool.near): track as FT, not staking pool.
                    // The FT token (e.g. stNEAR) is the real asset; the staking balance
                    // is just its NEAR value and would double-count.
                    console.log(`    Found dual-interface contract (staking+FT) via WASM: ${counterparty} — tracking as FT`);
                    discoveredFtContracts.push(counterparty);
                } else if (contractType.isStakingPool) {
                    console.log(`    Found staking pool via WASM: ${counterparty}`);
                    // Gather block range from NEAR records with this counterparty
                    for (const record of records) {
                        if (record.token_id !== 'near' || record.counterparty !== counterparty) continue;
                        if (!poolData.has(counterparty)) {
                            poolData.set(counterparty, { firstBlock: record.block_height, lastBlock: record.block_height, lastWithdrawalBlock: null });
                        }
                        const data = poolData.get(counterparty)!;
                        data.firstBlock = Math.min(data.firstBlock, record.block_height);
                        data.lastBlock = Math.max(data.lastBlock, record.block_height);

                        if (BigInt(record.amount) > 0n) {
                            data.lastWithdrawalBlock = data.lastWithdrawalBlock
                                ? Math.max(data.lastWithdrawalBlock, record.block_height)
                                : record.block_height;
                        }
                    }
                }
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                if (msg.includes('rate limit') || msg.includes('Rate limit') || msg.includes('-429')) {
                    console.log(`    Rate limit hit during WASM inspection, stopping checks`);
                    rateLimited = true;
                }
                // Other errors: contract may not exist or WASM download failed — skip silently
            }
        }
    }

    const stakingPools: StakingPoolRange[] = [];
    for (const [pool, data] of poolData) {
        stakingPools.push({
            pool,
            firstDepositBlock: data.firstBlock,
            lastWithdrawalBlock: data.lastWithdrawalBlock
        });
    }

    return { stakingPools, discoveredFtContracts };
}

/**
 * Enrich transaction entry with staking pool balances if it involves staking pool transfers
 */
export async function enrichWithStakingPoolBalances(
    accountId: string,
    entry: TransactionEntry,
    knownStakingPools?: string[]
): Promise<void> {
    if (!entry.transfers || entry.transfers.length === 0) {
        return;
    }

    const knownSet = knownStakingPools ? new Set(knownStakingPools) : null;

    // Find staking pool transfers (deposits/withdrawals)
    // Match by regex OR by known staking pools discovered via WASM inspection
    const stakingPools = entry.transfers
        .filter(t => t.counterparty && (isStakingPool(t.counterparty) || knownSet?.has(t.counterparty)))
        .map(t => t.counterparty!)
        .filter((pool, index, self) => self.indexOf(pool) === index); // unique

    if (stakingPools.length === 0) {
        return;
    }

    // Query staking balances for these pools at block (before) and block+1 (after)
    // Note: Due to NEAR's cross-contract call mechanism, the staking pool contract state
    // updates when the receipt executes, which is typically block+1 after the originating transaction
    try {
        // Query balance BEFORE the staking pool receipt executes (at block)
        const stakingBalancesBefore = await getStakingPoolBalances(accountId, entry.block, stakingPools);

        // Query balance AFTER the staking pool receipt executes (at block + 1)
        const stakingBalancesAfter = await getStakingPoolBalances(accountId, entry.block + 1, stakingPools);

        // Add to balanceBefore if we got results
        if (Object.keys(stakingBalancesBefore).length > 0) {
            if (!entry.balanceBefore) {
                entry.balanceBefore = {
                    near: '0',
                    fungibleTokens: {},
                    intentsTokens: {},
                    stakingPools: {}
                };
            }
            if (!entry.balanceBefore.stakingPools) {
                entry.balanceBefore.stakingPools = {};
            }
            Object.assign(entry.balanceBefore.stakingPools, stakingBalancesBefore);
        }

        // Add to balanceAfter if we got results
        if (Object.keys(stakingBalancesAfter).length > 0) {
            if (!entry.balanceAfter) {
                entry.balanceAfter = {
                    near: '0',
                    fungibleTokens: {},
                    intentsTokens: {},
                    stakingPools: {}
                };
            }
            if (!entry.balanceAfter.stakingPools) {
                entry.balanceAfter.stakingPools = {};
            }
            Object.assign(entry.balanceAfter.stakingPools, stakingBalancesAfter);
        }

        // Normalize snapshots to ensure both have the same staking pool keys
        if (entry.balanceBefore && entry.balanceAfter) {
            const { before: normalizedBefore, after: normalizedAfter } = normalizeBalanceSnapshots(
                entry.balanceBefore,
                entry.balanceAfter
            );
            entry.balanceBefore = normalizedBefore;
            entry.balanceAfter = normalizedAfter;
        }

        // Compute staking balance changes and add to entry.changes.stakingChanged
        // This is critical for V2 format to create staking balance change records
        for (const pool of stakingPools) {
            const beforeBalance = BigInt(stakingBalancesBefore[pool] || '0');
            const afterBalance = BigInt(stakingBalancesAfter[pool] || '0');
            const diff = afterBalance - beforeBalance;

            if (diff !== 0n) {
                if (!entry.changes.stakingChanged) {
                    entry.changes.stakingChanged = {};
                }
                entry.changes.stakingChanged[pool] = {
                    start: beforeBalance.toString(),
                    end: afterBalance.toString(),
                    diff: diff.toString()
                };
            }
        }
    } catch (error) {
        // Don't fail the whole process if staking balance query fails
        console.error(`  Warning: Could not fetch staking balance for pools at block ${entry.block}:`, error);
    }
}

/**
 * Backfill historical balance records for discovered FT contracts.
 * When a new FT is discovered with a non-zero balance, this searches backward
 * to find when the balance was first acquired and creates records for all changes.
 */
async function backfillDiscoveredFtHistory(
    accountId: string,
    history: AccountHistory,
    outputFile: string
): Promise<number> {
    if (!history.discoveredFtContracts || history.discoveredFtContracts.length === 0) {
        return 0;
    }
    if (!history.records || history.records.length === 0) {
        return 0;
    }

    const MAX_ITERATIONS = 20;
    let totalRecordsAdded = 0;

    for (const ftContract of history.discoveredFtContracts) {
        if (getStopSignal()) break;

        // Get existing records for this FT
        const ftRecords = filterRecordsByToken(history.records, ftContract);
        if (ftRecords.length === 0) continue;

        // Sort by block height ascending and check if earliest has non-zero balance_before
        const sorted = [...ftRecords].sort((a, b) => a.block_height - b.block_height);
        const earliest = sorted[0]!;

        if (earliest.balance_before === '0') {
            // Already have full history for this FT
            continue;
        }

        // Determine search range: from account's first known block to the earliest FT record
        const searchStart = history.metadata?.firstBlock || 0;
        const searchEnd = earliest.block_height - 1;

        if (searchEnd <= searchStart) continue;

        console.log(`\n  Backfilling ${ftContract}: searching blocks ${searchStart.toLocaleString()} - ${searchEnd.toLocaleString()}`);

        let currentSearchEnd = searchEnd;
        let iterations = 0;

        while (iterations < MAX_ITERATIONS && !getStopSignal()) {
            if (currentSearchEnd <= searchStart) {
                console.log(`    Reached account start — backfill complete`);
                break;
            }

            let balanceChange;
            try {
                balanceChange = await findLatestBalanceChangingBlock(
                    accountId,
                    searchStart,
                    currentSearchEnd,
                    [ftContract],  // Only search for this FT
                    null,          // No intents tokens
                    false          // Don't check NEAR
                );
            } catch (error: any) {
                if (error.message.includes('rate limit') || error.message.includes('cancelled')) {
                    console.log(`    Rate limited — saving progress`);
                    saveHistory(outputFile, history);
                    break;
                }
                if (error.message.includes('does not exist')) {
                    console.log(`    Account didn't exist — backfill complete`);
                    break;
                }
                throw error;
            }

            if (!balanceChange.hasChanges || !balanceChange.block) {
                console.log(`    No more changes found — backfill complete`);
                break;
            }

            // Extract FT balance before and after the change
            const ftBalanceBefore = balanceChange.startBalance?.fungibleTokens?.[ftContract] || '0';
            const ftBalanceAfter = balanceChange.endBalance?.fungibleTokens?.[ftContract] || '0';

            if (ftBalanceBefore === ftBalanceAfter) {
                // The binary search found a change in another asset (shouldn't happen with filter, but be safe)
                currentSearchEnd = balanceChange.block - 1;
                iterations++;
                continue;
            }

            const amount = (BigInt(ftBalanceAfter) - BigInt(ftBalanceBefore)).toString();
            const blockTimestamp = await getBlockTimestamp(balanceChange.block);
            const timestampStr = blockTimestamp
                ? new Date(Math.floor(blockTimestamp / 1_000_000)).toISOString()
                : null;

            const record: BalanceChangeRecord = {
                block_height: balanceChange.block,
                block_timestamp: timestampStr,
                tx_hash: null,
                tx_block: null,
                signer_id: null,
                receiver_id: null,
                predecessor_id: null,
                token_id: ftContract,
                receipt_id: null,
                counterparty: null,
                amount,
                balance_before: ftBalanceBefore,
                balance_after: ftBalanceAfter
            };

            history.records.push(record);
            totalRecordsAdded++;
            console.log(`    Found change at block ${balanceChange.block.toLocaleString()}: ${ftBalanceBefore} → ${ftBalanceAfter}`);

            saveHistory(outputFile, history);

            // If balance_before is '0', we've found the initial acquisition
            if (ftBalanceBefore === '0') {
                console.log(`    Found initial acquisition — backfill complete`);
                break;
            }

            // Continue searching earlier
            currentSearchEnd = balanceChange.block - 1;
            iterations++;
        }

        // After backfill, fill any intermediate gaps
        if (totalRecordsAdded > 0 && !getStopSignal()) {
            const updatedFtRecords = filterRecordsByToken(history.records, ftContract);
            const gaps = detectTokenGaps(updatedFtRecords);
            const ftGaps = gaps.filter(g => g.token_id === ftContract);

            if (ftGaps.length > 0) {
                console.log(`    Found ${ftGaps.length} intermediate gap(s) — filling...`);
                for (const gap of ftGaps) {
                    if (getStopSignal()) break;

                    let gapChange;
                    try {
                        gapChange = await findLatestBalanceChangingBlock(
                            accountId,
                            gap.from_block,
                            gap.to_block,
                            [ftContract],
                            null,
                            false
                        );
                    } catch {
                        continue;
                    }

                    if (gapChange.hasChanges && gapChange.block) {
                        const gapFtBefore = gapChange.startBalance?.fungibleTokens?.[ftContract] || '0';
                        const gapFtAfter = gapChange.endBalance?.fungibleTokens?.[ftContract] || '0';
                        if (gapFtBefore !== gapFtAfter) {
                            const gapAmount = (BigInt(gapFtAfter) - BigInt(gapFtBefore)).toString();
                            const gapTimestamp = await getBlockTimestamp(gapChange.block);
                            const gapTimestampStr = gapTimestamp
                                ? new Date(Math.floor(gapTimestamp / 1_000_000)).toISOString()
                                : null;

                            history.records.push({
                                block_height: gapChange.block,
                                block_timestamp: gapTimestampStr,
                                tx_hash: null,
                                tx_block: null,
                                signer_id: null,
                                receiver_id: null,
                                predecessor_id: null,
                                token_id: ftContract,
                                receipt_id: null,
                                counterparty: null,
                                amount: gapAmount,
                                balance_before: gapFtBefore,
                                balance_after: gapFtAfter
                            });
                            totalRecordsAdded++;
                            console.log(`    Filled gap at block ${gapChange.block.toLocaleString()}: ${gapFtBefore} → ${gapFtAfter}`);
                        }
                    }
                }
                if (totalRecordsAdded > 0) {
                    saveHistory(outputFile, history);
                }
            }
        }
    }

    if (totalRecordsAdded > 0) {
        console.log(`\n  Backfilled ${totalRecordsAdded} FT record(s) total`);
    }

    return totalRecordsAdded;
}

/**
 * Collect staking reward entries between transactions
 * Run the full staking repair pipeline:
 * 1. collectStakingRewards - epoch boundary snapshots
 * 2. repairMissingStakingRecordsV2 - find missing deposit/withdrawal records
 * 3. fillStakingGapsV2 - fill reward gaps between records
 */
async function runStakingPipeline(
    accountId: string,
    history: AccountHistory,
    outputFile: string,
    maxEpochsToCheck?: number,
    endBlock?: number
): Promise<void> {
    const stakingRewards = await collectStakingRewards(accountId, history, outputFile, maxEpochsToCheck, endBlock);
    if (stakingRewards > 0) {
        console.log(`\nAdded ${stakingRewards} staking reward entries`);
    }
    const stakingRecordsRepaired = await repairMissingStakingRecordsV2(accountId, history, outputFile);
    if (stakingRecordsRepaired > 0) {
        console.log(`\nRepaired ${stakingRecordsRepaired} missing staking record(s)`);
    }
    const gapsFilled = await fillStakingGapsV2(accountId, history, outputFile);
    if (gapsFilled > 0) {
        console.log(`\nFilled ${gapsFilled} staking gap(s) with binary search`);
    }

    // Fix any records with null timestamps (e.g. from missing epoch boundary blocks)
    const timestampsRepaired = await repairNullTimestamps(history, outputFile);
    if (timestampsRepaired > 0) {
        console.log(`\nRepaired ${timestampsRepaired} null timestamp(s)`);
    }
}

/**
 * Binary search to find the exact block where a staking pool balance changed.
 * Returns the first block where the balance differs from expectedBalance,
 * or null if no change point was found.
 */
async function findStakingBalanceChangeBlock(
    accountId: string,
    pool: string,
    fromBlock: number,
    toBlock: number,
    expectedBalance: string
): Promise<number | null> {
    let low = fromBlock + 1;  // fromBlock already has expectedBalance
    let high = toBlock;

    while (low < high) {
        if (getStopSignal()) return null;
        const mid = Math.floor((low + high) / 2);
        const balances = await getStakingPoolBalances(accountId, mid, [pool]);
        const balance = balances[pool] || '0';

        if (balance === expectedBalance) {
            low = mid + 1;
        } else {
            high = mid;
        }
    }

    if (low > fromBlock + 1 || low <= toBlock) {
        // Verify the found block actually has a different balance
        const balances = await getStakingPoolBalances(accountId, low, [pool]);
        const balance = balances[pool] || '0';
        if (balance !== expectedBalance) {
            return low;
        }
    }

    return null;
}

/**
 * Creates synthetic transaction entries for staking balance changes at epoch boundaries
 * Only checks epochs where staking was active (between first deposit and full withdrawal)
 */
export async function collectStakingRewards(
    accountId: string,
    history: AccountHistory,
    outputFile: string,
    maxEpochsToCheck?: number,
    endBlockLimit?: number
): Promise<number> {
    const discovery = await discoverStakingPoolsWithRanges(history);
    const poolRanges = discovery.stakingPools;

    // Store discovered FT contracts (dual-interface like meta-pool.near)
    // and create an immediate balance snapshot for any that lack records
    if (discovery.discoveredFtContracts.length > 0) {
        if (!history.discoveredFtContracts) history.discoveredFtContracts = [];
        for (const ft of discovery.discoveredFtContracts) {
            if (!history.discoveredFtContracts.includes(ft)) {
                history.discoveredFtContracts.push(ft);
            }
        }
        console.log(`\nDiscovered FT contracts (dual-interface): ${discovery.discoveredFtContracts.join(', ')}`);

        // Find discovered FTs that have no records yet
        const existingFtTokenIds = new Set(history.records?.map(r => r.token_id) || []);
        const ftsMissingRecords = history.discoveredFtContracts.filter(ft => !existingFtTokenIds.has(ft));

        if (ftsMissingRecords.length > 0) {
            if (!history.records) history.records = [];
            const snapshotBlock = endBlockLimit || await getCurrentBlockHeight();
            const blockTimestamp = await getBlockTimestamp(snapshotBlock);
            const timestampStr = blockTimestamp
                ? new Date(Math.floor(blockTimestamp / 1_000_000)).toISOString()
                : null;

            for (const ft of ftsMissingRecords) {
                try {
                    const balance = await callViewFunction(ft, 'ft_balance_of', { account_id: accountId }, snapshotBlock) as string;
                    if (balance && BigInt(balance) > 0n) {
                        history.records.push({
                            block_height: snapshotBlock,
                            block_timestamp: timestampStr,
                            tx_hash: null,
                            tx_block: null,
                            signer_id: null,
                            receiver_id: null,
                            predecessor_id: null,
                            token_id: ft,
                            receipt_id: null,
                            counterparty: null,
                            amount: '0',
                            balance_before: balance,
                            balance_after: balance
                        });
                        console.log(`    Created initial snapshot for ${ft}: balance=${balance}`);
                    }
                } catch {
                    // ft_balance_of failed — skip
                }
            }
            saveHistory(outputFile, history);
        }

        // Backfill historical records for discovered FTs
        await backfillDiscoveredFtHistory(accountId, history, outputFile);
    }

    if (poolRanges.length === 0) {
        console.log('No staking pools discovered from transaction history');
        return 0;
    }

    const stakingPools = poolRanges.map(r => r.pool);
    console.log(`\nDiscovered staking pools: ${stakingPools.join(', ')}`);
    history.stakingPools = stakingPools;

    // Get current block height or use provided limit to check active pools up to present
    const currentBlockHeight = endBlockLimit || await getCurrentBlockHeight();

    // For each pool, determine the actual active staking range
    // Check balance at last withdrawal to see if it was a full withdrawal
    const activeRanges: { pool: string, startBlock: number, endBlock: number }[] = [];

    for (const range of poolRanges) {
        let endBlock: number;
        
        if (range.lastWithdrawalBlock) {
            // Check if balance is 0 after the last withdrawal
            const balanceAfterWithdrawal = await getStakingPoolBalances(
                accountId, 
                range.lastWithdrawalBlock + 10, // Check slightly after to ensure receipt processed
                [range.pool]
            );
            
            if (BigInt(balanceAfterWithdrawal[range.pool] || '0') === 0n) {
                // Balance was 0 shortly after withdrawal — but check current block
                // in case the account re-staked shortly after (unstake + re-deposit
                // within the same transaction batch can create a brief zero-balance gap)
                const currentBalance = await getStakingPoolBalances(
                    accountId, currentBlockHeight, [range.pool]
                );
                if (BigInt(currentBalance[range.pool] || '0') > 0n) {
                    // Re-staked after withdrawal — continue tracking
                    endBlock = currentBlockHeight;
                    console.log(`  ${range.pool}: active from block ${range.firstDepositBlock} to ${endBlock} (re-staked after withdrawal)`);
                } else {
                    // Full withdrawal - only check epochs up to the withdrawal
                    endBlock = range.lastWithdrawalBlock;
                    console.log(`  ${range.pool}: active from block ${range.firstDepositBlock} to ${endBlock} (fully withdrawn)`);
                }
            } else {
                // Partial withdrawal - still active, check to current block height
                endBlock = currentBlockHeight;
                console.log(`  ${range.pool}: active from block ${range.firstDepositBlock} to ${endBlock} (still staking)`);
            }
        } else {
            // No withdrawals yet - check to current block height
            endBlock = currentBlockHeight;
            console.log(`  ${range.pool}: active from block ${range.firstDepositBlock} to ${endBlock} (still staking)`);
        }
        
        activeRanges.push({
            pool: range.pool,
            startBlock: range.firstDepositBlock,
            endBlock
        });
    }
    
    // Ensure withdrawal records exist for fully withdrawn pools.
    // This catches the case where the pool balance dropped to 0 at the withdrawal block
    // but no staking record was created (e.g., no adjacent unstake fee transaction).
    if (history.records && history.records.length > 0) {
        for (const range of activeRanges) {
            const poolRange = poolRanges.find(r => r.pool === range.pool);
            if (!poolRange?.lastWithdrawalBlock || range.endBlock !== poolRange.lastWithdrawalBlock) {
                continue; // Not fully withdrawn
            }

            const withdrawalBlock = poolRange.lastWithdrawalBlock;

            // Check if a withdrawal staking record already exists near this block
            const hasWithdrawalRecord = history.records.some(r =>
                r.token_id === range.pool &&
                r.balance_after === '0' &&
                Math.abs(r.block_height - withdrawalBlock) <= 2
            );
            if (hasWithdrawalRecord) continue;

            // Search for the balance transition near the withdrawal block.
            // The pool balance may drop 1-2 blocks before the NEAR transfer arrives.
            let transitionBlock: number | undefined;
            let balBefore = 0n;
            let balAfter = 0n;

            for (let offset = 0; offset <= 2; offset++) {
                const checkBlock = withdrawalBlock - offset;
                const before = BigInt((await getStakingPoolBalances(accountId, checkBlock - 1, [range.pool]))[range.pool] || '0');
                const after = BigInt((await getStakingPoolBalances(accountId, checkBlock, [range.pool]))[range.pool] || '0');
                if (after - before !== 0n) {
                    transitionBlock = checkBlock;
                    balBefore = before;
                    balAfter = after;
                    break;
                }
            }

            if (transitionBlock !== undefined) {
                const blockTimestamp = await getBlockTimestamp(transitionBlock);
                const nearTransfer = history.records.find(r =>
                    r.token_id === 'near' &&
                    r.counterparty === range.pool &&
                    Math.abs(r.block_height - withdrawalBlock) <= 2
                );

                const record: BalanceChangeRecord = {
                    block_height: transitionBlock,
                    block_timestamp: blockTimestamp ? new Date(Math.floor(blockTimestamp / 1_000_000)).toISOString() : null,
                    tx_hash: nearTransfer?.tx_hash || null,
                    tx_block: nearTransfer?.tx_block || null,
                    signer_id: nearTransfer?.signer_id || null,
                    receiver_id: nearTransfer?.receiver_id || null,
                    predecessor_id: nearTransfer?.predecessor_id || null,
                    token_id: range.pool,
                    receipt_id: nearTransfer?.receipt_id || null,
                    counterparty: range.pool,
                    amount: (balAfter - balBefore).toString(),
                    balance_before: balBefore.toString(),
                    balance_after: balAfter.toString()
                };

                history.records.push(record);
                console.log(`  Created withdrawal staking record for ${range.pool} at block ${transitionBlock}`);
            }
        }
    }

    // Find all staking balance changes at epoch boundaries for each pool's active range
    if (!history.records) history.records = [];

    // Build a set of existing staking data by block and pool from V2 records
    const existingStakingData = new Set<string>();
    for (const record of history.records) {
        if (isStakingPool(record.token_id)) {
            existingStakingData.add(`${record.block_height}:${record.token_id}`);
        }
    }

    let addedCount = 0;

    for (const range of activeRanges) {
        console.log(`\nChecking staking balance changes for ${range.pool}...`);
        console.log(`  Block range: ${range.startBlock} - ${range.endBlock}`);

        // Calculate which epoch boundaries need to be checked
        const firstEpochBoundary = Math.ceil(range.startBlock / EPOCH_LENGTH) * EPOCH_LENGTH;
        const epochBoundaries: number[] = [];

        for (let block = firstEpochBoundary; block <= range.endBlock; block += EPOCH_LENGTH) {
            const key = `${block}:${range.pool}`;
            if (!existingStakingData.has(key)) {
                epochBoundaries.push(block);
            }
        }

        // Note: We intentionally do NOT check the "final block" if it's not at an epoch boundary.
        // Staking rewards only accrue at epoch boundaries (every 43200 blocks / ~12 hours).
        // Checking non-epoch blocks during frequent sync cycles would create redundant entries
        // since the balance won't have changed from rewards within an incomplete epoch.
        // Withdrawal transactions are captured separately as regular transfers.

        const totalEpochs = Math.ceil((range.endBlock - firstEpochBoundary) / EPOCH_LENGTH);
        const alreadyChecked = totalEpochs - epochBoundaries.length;
        if (alreadyChecked > 0) {
            console.log(`  Skipping ${alreadyChecked} epoch(s) with existing staking data`);
        }

        if (epochBoundaries.length === 0) {
            console.log('  All epochs already have staking data');
            continue;
        }

        // Limit epochs to check if maxEpochsToCheck is set (for incremental sync)
        const epochsToCheck = maxEpochsToCheck && maxEpochsToCheck < epochBoundaries.length
            ? epochBoundaries.slice(0, maxEpochsToCheck)
            : epochBoundaries;

        if (maxEpochsToCheck && epochsToCheck.length < epochBoundaries.length) {
            console.log(`  Limited to ${epochsToCheck.length} epoch(s) this cycle (${epochBoundaries.length - epochsToCheck.length} remaining for next cycle)`);
        }

        console.log(`  Checking ${epochsToCheck.length} epoch(s) without existing data`);

        // Determine previous balance and block from the last existing staking record for this pool
        const existingPoolRecords = history.records
            .filter(r => r.token_id === range.pool)
            .sort((a, b) => a.block_height - b.block_height);

        // Find the record just before the first epoch to check
        let prevBalance: string | null = null;
        let prevBlock: number = range.startBlock;
        for (const rec of existingPoolRecords) {
            if (epochsToCheck.length > 0 && rec.block_height < epochsToCheck[0]!) {
                prevBalance = rec.balance_after;
                prevBlock = rec.block_height;
            }
        }

        for (let i = 0; i < epochsToCheck.length; i++) {
            if (getStopSignal()) {
                throw new Error('Operation cancelled by user');
            }

            const block = epochsToCheck[i];
            if (block === undefined) {
                continue;
            }

            console.log(`    Checking epoch ${i + 1}/${epochsToCheck.length} at block ${block}...`);

            const currentBalances = await getStakingPoolBalances(accountId, block, [range.pool]);
            const currentBalance = currentBalances[range.pool] || '0';

            // Compute reward amount by comparing with previous balance
            let balanceBefore: string;
            let amount: string;
            if (prevBalance !== null) {
                balanceBefore = prevBalance;
                const diff = BigInt(currentBalance) - BigInt(prevBalance);
                amount = diff.toString();
            } else {
                // First snapshot - no previous balance to compare with
                balanceBefore = currentBalance;
                amount = '0';
            }

            // Detect deposits/withdrawals: if the balance change is much larger than
            // a typical staking reward, it likely includes a deposit or withdrawal.
            // Typical rewards are < 0.1% of stake per epoch. A change > 1% is suspicious.
            const ONE_NEAR = 1_000_000_000_000_000_000_000_000n;
            const diffBigInt = BigInt(currentBalance) - BigInt(prevBalance || '0');
            const absDiff = diffBigInt < 0n ? -diffBigInt : diffBigInt;
            const prevBalBigInt = BigInt(prevBalance || '0');
            const depositThreshold = prevBalBigInt > 0n
                ? (prevBalBigInt / 100n > ONE_NEAR ? prevBalBigInt / 100n : ONE_NEAR)
                : ONE_NEAR;

            if (prevBalance !== null && absDiff > depositThreshold && prevBlock < block) {
                // Likely a deposit or withdrawal - find the exact transaction
                const changeBlock = await findStakingBalanceChangeBlock(
                    accountId, range.pool, prevBlock, block, prevBalance
                );

                if (changeBlock !== null && changeBlock !== block) {
                    // Get balance before and after the deposit/withdrawal
                    const balBeforeChange = (await getStakingPoolBalances(accountId, changeBlock - 1, [range.pool]))[range.pool] || '0';
                    const balAfterChange = (await getStakingPoolBalances(accountId, changeBlock, [range.pool]))[range.pool] || '0';
                    const changeAmount = BigInt(balAfterChange) - BigInt(balBeforeChange);
                    const absChangeAmount = changeAmount < 0n ? -changeAmount : changeAmount;

                    // Only split if the deposit/withdrawal amount is significant
                    // (skip if the binary search landed on a block with no actual balance change)
                    if (absChangeAmount > depositThreshold) {
                    // Find a nearby NEAR record to link the tx_hash
                    const nearRecord = history.records.find(r =>
                        r.token_id === 'near' &&
                        Math.abs(r.block_height - changeBlock) <= 2
                    );

                    const changeBlockTimestamp = await getBlockTimestamp(changeBlock);
                    const changeTimestampStr = changeBlockTimestamp
                        ? new Date(Math.floor(changeBlockTimestamp / 1_000_000)).toISOString()
                        : null;

                    // Create the deposit/withdrawal record at the actual transaction block
                    history.records.push({
                        block_height: changeBlock,
                        block_timestamp: changeTimestampStr,
                        tx_hash: nearRecord?.tx_hash || null,
                        tx_block: nearRecord?.tx_block || null,
                        signer_id: nearRecord?.signer_id || null,
                        receiver_id: nearRecord?.receiver_id || null,
                        predecessor_id: nearRecord?.predecessor_id || null,
                        token_id: range.pool,
                        receipt_id: nearRecord?.receipt_id || null,
                        counterparty: range.pool,
                        amount: changeAmount.toString(),
                        balance_before: balBeforeChange,
                        balance_after: balAfterChange
                    });
                    addedCount++;
                    existingStakingData.add(`${changeBlock}:${range.pool}`);
                    console.log(`      Found deposit/withdrawal at block ${changeBlock}: ${changeAmount.toString()}${nearRecord?.tx_hash ? ` (tx: ${nearRecord.tx_hash})` : ''}`);

                    // Now create the epoch boundary record with just the reward since the deposit
                    const rewardSinceChange = BigInt(currentBalance) - BigInt(balAfterChange);
                    const epochBlockTimestamp = await getBlockTimestamp(block);
                    const epochTimestampStr = epochBlockTimestamp
                        ? new Date(Math.floor(epochBlockTimestamp / 1_000_000)).toISOString()
                        : null;

                    history.records.push({
                        block_height: block,
                        block_timestamp: epochTimestampStr,
                        tx_hash: null,
                        tx_block: null,
                        signer_id: null,
                        receiver_id: null,
                        predecessor_id: null,
                        token_id: range.pool,
                        receipt_id: null,
                        counterparty: range.pool,
                        amount: rewardSinceChange.toString(),
                        balance_before: balAfterChange,
                        balance_after: currentBalance
                    });
                    addedCount++;
                    prevBalance = currentBalance;
                    prevBlock = block;

                    if (addedCount % 10 === 0) {
                        saveHistoryAfterRepair(history, outputFile);
                        console.log(`  Added ${addedCount} staking snapshots...`);
                    }
                    continue;  // Skip the normal record creation below
                    }  // absChangeAmount > depositThreshold
                }  // changeBlock !== null
            }

            // Fetch block timestamp
            const blockTimestamp = await getBlockTimestamp(block);
            const timestampStr = blockTimestamp
                ? new Date(Math.floor(blockTimestamp / 1_000_000)).toISOString()
                : null;

            // Create V2 record with proper balance tracking
            history.records.push({
                block_height: block,
                block_timestamp: timestampStr,
                tx_hash: null,
                tx_block: null,
                signer_id: null,
                receiver_id: null,
                predecessor_id: null,
                token_id: range.pool,
                receipt_id: null,
                counterparty: range.pool,
                amount: amount,
                balance_before: balanceBefore,
                balance_after: currentBalance
            });
            addedCount++;
            prevBalance = currentBalance;
            prevBlock = block;

            // Save periodically
            if (addedCount % 10 === 0) {
                saveHistoryAfterRepair(history, outputFile);
                console.log(`  Added ${addedCount} staking snapshots...`);
            }
        }
    }

    if (addedCount === 0) {
        console.log('No new staking snapshots to create');
        return 0;
    }

    // Final save
    saveHistoryAfterRepair(history, outputFile);
    console.log(`Created ${addedCount} staking snapshot(s)`);
    return addedCount;
}

/**
 * Fill gaps in V2 format staking balance history using binary search.
 *
 * V2 format stores each balance change as a separate BalanceChangeRecord.
 * This function detects gaps between consecutive records for the same token
 * and uses binary search to find the exact block where rewards were applied.
 *
 * @param accountId - The account to fill gaps for
 * @param history - The account history (will be modified in place)
 * @param outputFile - Path to save the history file
 * @returns Number of reward entries added
 */
export async function fillStakingGapsV2(
    accountId: string,
    history: AccountHistory,
    outputFile: string
): Promise<number> {
    if (!history.records || history.records.length === 0) {
        console.log('No V2 records found in history');
        return 0;
    }

    // Group records by staking pool token
    const poolRecords = new Map<string, BalanceChangeRecord[]>();
    for (const record of history.records) {
        if (isStakingPool(record.token_id)) {
            if (!poolRecords.has(record.token_id)) {
                poolRecords.set(record.token_id, []);
            }
            poolRecords.get(record.token_id)!.push(record);
        }
    }

    if (poolRecords.size === 0) {
        // Try using stakingPools array from history
        if (history.stakingPools && history.stakingPools.length > 0) {
            for (const pool of history.stakingPools) {
                const records = history.records.filter(r => r.token_id === pool);
                if (records.length > 0) {
                    poolRecords.set(pool, records);
                }
            }
        }
    }

    if (poolRecords.size === 0) {
        console.log('No staking pool records found in V2 history');
        return 0;
    }

    console.log(`\nChecking for staking gaps in ${poolRecords.size} pool(s) (V2 format)...`);

    let totalGapsFound = 0;
    let totalRewardsAdded = 0;

    for (const [pool, records] of poolRecords) {
        // Sort by block height ascending
        const sorted = [...records].sort((a, b) => a.block_height - b.block_height);

        if (sorted.length < 2) {
            continue;
        }

        // Find gaps between consecutive records
        const gaps: Array<{
            fromBlock: number;
            toBlock: number;
            expectedBalance: string;  // balance_after of earlier record
            actualBalance: string;    // balance_before of later record
        }> = [];

        for (let i = 0; i < sorted.length - 1; i++) {
            const current = sorted[i]!;
            const next = sorted[i + 1]!;

            if (current.balance_after !== next.balance_before) {
                gaps.push({
                    fromBlock: current.block_height,
                    toBlock: next.block_height,
                    expectedBalance: current.balance_after,
                    actualBalance: next.balance_before
                });
            }
        }

        if (gaps.length === 0) {
            continue;
        }

        console.log(`  ${pool}: Found ${gaps.length} gap(s) to fill`);
        totalGapsFound += gaps.length;

        // Fill each gap by iterating through epoch boundaries
        // Staking rewards only accrue at epoch boundaries (~43,200 blocks / ~12 hours)
        for (const gap of gaps) {
            if (getStopSignal()) {
                break;
            }

            // Calculate epoch boundaries within the gap (ONLY epoch boundaries, not gap endpoints)
            // Gap endpoints already have records - we're filling the space between them
            const firstEpoch = Math.ceil(gap.fromBlock / EPOCH_LENGTH);
            const lastEpoch = Math.floor(gap.toBlock / EPOCH_LENGTH);

            // Build list of epoch boundary checkpoints only
            const epochBoundaries: number[] = [];
            for (let epoch = firstEpoch; epoch <= lastEpoch; epoch++) {
                const boundaryBlock = epoch * EPOCH_LENGTH;
                if (boundaryBlock > gap.fromBlock && boundaryBlock < gap.toBlock) {
                    epochBoundaries.push(boundaryBlock);
                }
            }

            if (epochBoundaries.length === 0) {
                // No intermediate epoch boundaries (single-epoch gap).
                // The reward happened between the two consecutive records.
                // Create a correction record at the later block to capture the balance change.
                const balanceDiff = BigInt(gap.actualBalance) - BigInt(gap.expectedBalance);
                if (balanceDiff > 0n) {
                    const blockTimestamp = await getBlockTimestamp(gap.toBlock);
                    const record: BalanceChangeRecord = {
                        block_height: gap.toBlock,
                        block_timestamp: blockTimestamp ? new Date(Math.floor(blockTimestamp / 1_000_000)).toISOString() : null,
                        tx_hash: null,
                        tx_block: null,
                        signer_id: null,
                        receiver_id: null,
                        predecessor_id: null,
                        token_id: pool,
                        receipt_id: null,
                        counterparty: pool,
                        amount: balanceDiff.toString(),
                        balance_before: gap.expectedBalance,
                        balance_after: gap.actualBalance
                    };
                    history.records!.push(record);
                    totalRewardsAdded++;
                    console.log(`    Fixed single-epoch gap at block ${gap.toBlock}: reward ${balanceDiff.toString()}`);
                }
                continue;
            }

            // Query balance at each epoch boundary and create records when balance changes
            let prevBalance = BigInt(gap.expectedBalance);
            let prevBlock = gap.fromBlock;

            for (const epochBlock of epochBoundaries) {
                if (getStopSignal()) {
                    break;
                }

                const balances = await getStakingPoolBalances(accountId, epochBlock, [pool]);
                const currentBalance = BigInt(balances[pool] || '0');

                // Check if balance changed (reward accrued)
                const diff = currentBalance - prevBalance;
                if (diff > 0n) {
                    // Found a reward - create record at this epoch boundary
                    const blockTimestamp = await getBlockTimestamp(epochBlock);

                    const record: BalanceChangeRecord = {
                        block_height: epochBlock,
                        block_timestamp: blockTimestamp ? new Date(Math.floor(blockTimestamp / 1_000_000)).toISOString() : null,
                        tx_hash: null,  // Synthetic entry, no transaction
                        tx_block: null,
                        signer_id: null,
                        receiver_id: null,
                        predecessor_id: null,
                        token_id: pool,
                        receipt_id: null,
                        counterparty: pool,
                        amount: diff.toString(),
                        balance_before: prevBalance.toString(),
                        balance_after: currentBalance.toString()
                    };

                    history.records!.push(record);
                    totalRewardsAdded++;
                    console.log(`    Found reward at epoch block ${epochBlock}: ${diff.toString()} (${prevBlock} -> ${epochBlock})`);
                }

                prevBalance = currentBalance;
                prevBlock = epochBlock;
            }
        }
    }

    if (totalRewardsAdded > 0) {
        saveHistoryAfterRepair(history, outputFile);
        console.log(`\nAdded ${totalRewardsAdded} staking reward entries from ${totalGapsFound} gap(s)`);
    } else if (totalGapsFound > 0) {
        console.log(`\nFound ${totalGapsFound} gap(s) but no rewards to add`);
    }

    return totalRewardsAdded;
}

/**
 * Repair staking records that look like deposits/withdrawals but have tx_hash=null.
 * These occur when collectStakingRewards() captures a deposit as an epoch boundary snapshot.
 *
 * For each suspicious record (tx_hash=null with amount > threshold), this function:
 * 1. Binary searches to find the exact block where the balance changed
 * 2. Links the tx_hash from a nearby NEAR record
 * 3. Splits the record into a deposit record (with tx_hash) and a reward record
 */
export async function repairStakingDepositsWithoutTxHash(
    accountId: string,
    history: AccountHistory,
    outputFile: string
): Promise<number> {
    if (!history.records || history.records.length === 0) {
        return 0;
    }

    const ONE_NEAR = 1_000_000_000_000_000_000_000_000n;

    // Find staking records with tx_hash=null and large amounts (likely deposits)
    const stakingRecords = history.records.filter(r =>
        isStakingPool(r.token_id) && r.tx_hash === null
    );

    // Sort by token_id and block_height to find consecutive pairs
    const byPool = new Map<string, BalanceChangeRecord[]>();
    for (const record of stakingRecords) {
        if (!byPool.has(record.token_id)) {
            byPool.set(record.token_id, []);
        }
        byPool.get(record.token_id)!.push(record);
    }

    let totalFixed = 0;

    for (const [pool, records] of byPool) {
        const sorted = records.sort((a, b) => a.block_height - b.block_height);

        for (const record of sorted) {
            const amountBigInt = BigInt(record.amount);
            const absDiff = amountBigInt < 0n ? -amountBigInt : amountBigInt;
            const balBeforeBigInt = BigInt(record.balance_before);
            const threshold = balBeforeBigInt > 0n
                ? (balBeforeBigInt / 100n > ONE_NEAR ? balBeforeBigInt / 100n : ONE_NEAR)
                : ONE_NEAR;

            if (absDiff <= threshold) {
                continue;  // Normal reward, skip
            }

            // Find the previous record for this pool to get the search range
            const allPoolRecords = history.records
                .filter(r => r.token_id === pool)
                .sort((a, b) => a.block_height - b.block_height);
            const idx = allPoolRecords.findIndex(r => r === record);
            const prevRecord = idx > 0 ? allPoolRecords[idx - 1] : null;
            const fromBlock = prevRecord ? prevRecord.block_height : record.block_height - EPOCH_LENGTH;

            if (fromBlock >= record.block_height) continue;

            // Binary search for the exact deposit block
            const changeBlock = await findStakingBalanceChangeBlock(
                accountId, pool, fromBlock, record.block_height, record.balance_before
            );

            if (changeBlock === null || changeBlock === record.block_height) {
                continue;  // Can't find the deposit block, or it IS the epoch boundary
            }

            // Get balance before and after the deposit
            const balBeforeChange = (await getStakingPoolBalances(accountId, changeBlock - 1, [pool]))[pool] || '0';
            const balAfterChange = (await getStakingPoolBalances(accountId, changeBlock, [pool]))[pool] || '0';
            const changeAmount = BigInt(balAfterChange) - BigInt(balBeforeChange);
            const absChangeAmount = changeAmount < 0n ? -changeAmount : changeAmount;

            // Only repair if the deposit amount is actually significant
            if (absChangeAmount <= threshold) {
                continue;
            }

            // Find a nearby NEAR record for the tx_hash
            const nearRecord = history.records.find(r =>
                r.token_id === 'near' &&
                Math.abs(r.block_height - changeBlock) <= 2
            );

            const changeBlockTimestamp = await getBlockTimestamp(changeBlock);
            const changeTimestampStr = changeBlockTimestamp
                ? new Date(Math.floor(changeBlockTimestamp / 1_000_000)).toISOString()
                : null;

            // Create the deposit record at the actual transaction block
            history.records.push({
                block_height: changeBlock,
                block_timestamp: changeTimestampStr,
                tx_hash: nearRecord?.tx_hash || null,
                tx_block: nearRecord?.tx_block || null,
                signer_id: nearRecord?.signer_id || null,
                receiver_id: nearRecord?.receiver_id || null,
                predecessor_id: nearRecord?.predecessor_id || null,
                token_id: pool,
                receipt_id: nearRecord?.receipt_id || null,
                counterparty: pool,
                amount: changeAmount.toString(),
                balance_before: balBeforeChange,
                balance_after: balAfterChange
            });

            // Update the existing epoch boundary record to only show the reward since deposit
            const rewardSinceChange = BigInt(record.balance_after) - BigInt(balAfterChange);
            record.amount = rewardSinceChange.toString();
            record.balance_before = balAfterChange;

            totalFixed++;
            console.log(`  Repaired ${pool} at block ${record.block_height}: split deposit at block ${changeBlock} (${changeAmount.toString()})${nearRecord?.tx_hash ? ` tx: ${nearRecord.tx_hash}` : ''}`);

            if (getStopSignal()) break;
        }

        if (getStopSignal()) break;
    }

    if (totalFixed > 0) {
        saveHistoryAfterRepair(history, outputFile);
        console.log(`Repaired ${totalFixed} staking deposit(s) without tx_hash`);
    }

    return totalFixed;
}

/**
 * Repair V2 records by finding NEAR transfers to/from staking pools
 * that are missing corresponding staking balance change records.
 *
 * This can happen when:
 * - User deposits to a staking pool (NEAR goes out, staking balance increases)
 * - User withdraws from a staking pool (NEAR comes in, staking balance decreases)
 *
 * The function scans NEAR records for staking pool counterparties,
 * checks if there's a matching staking record at that block, and if not,
 * queries the pool balance and creates the missing record.
 */
export async function repairMissingStakingRecordsV2(
    accountId: string,
    history: AccountHistory,
    outputFile: string
): Promise<number> {
    if (!history.records || history.records.length === 0) {
        console.log('No V2 records found in history');
        return 0;
    }

    // Find NEAR records that involve staking pools
    const nearStakingTransfers = history.records.filter(record =>
        record.token_id === 'near' &&
        record.counterparty &&
        isStakingPool(record.counterparty)
    );

    if (nearStakingTransfers.length === 0) {
        console.log('No NEAR transfers involving staking pools found');
        return 0;
    }

    console.log(`\nChecking ${nearStakingTransfers.length} NEAR transfer(s) involving staking pools...`);

    // Group by pool
    const transfersByPool = new Map<string, BalanceChangeRecord[]>();
    for (const transfer of nearStakingTransfers) {
        const pool = transfer.counterparty!;
        if (!transfersByPool.has(pool)) {
            transfersByPool.set(pool, []);
        }
        transfersByPool.get(pool)!.push(transfer);
    }

    let recordsAdded = 0;

    for (const [pool, transfers] of transfersByPool) {
        // Get existing staking records for this pool
        const existingStakingBlocks = new Set(
            history.records
                .filter(r => r.token_id === pool)
                .map(r => r.block_height)
        );

        // Find transfers that don't have a corresponding staking record
        // Check block-1, block, and block+1 since staking operations can settle at any of these
        const missingTransfers = transfers.filter(t =>
            !existingStakingBlocks.has(t.block_height - 1) &&
            !existingStakingBlocks.has(t.block_height) &&
            !existingStakingBlocks.has(t.block_height + 1)
        );

        if (missingTransfers.length === 0) {
            continue;
        }

        console.log(`  ${pool}: ${missingTransfers.length} transfer(s) missing staking records`);

        for (const transfer of missingTransfers) {
            if (getStopSignal()) {
                break;
            }

            // Try to find the block where the staking balance changed.
            // Check forward (N→N+1, N+1→N+2) for deposits,
            // and backward (N-1→N) for withdrawals where the balance already dropped at block N.
            const balAtN = BigInt((await getStakingPoolBalances(accountId, transfer.block_height, [pool]))[pool] || '0');
            const balAtN1 = BigInt((await getStakingPoolBalances(accountId, transfer.block_height + 1, [pool]))[pool] || '0');

            let recordBlock: number | undefined;
            let balBefore: bigint;
            let balAfter: bigint;

            const diffForward = balAtN1 - balAtN;
            if (diffForward !== 0n) {
                // Balance changed at block N+1 (typical for deposits)
                recordBlock = transfer.block_height + 1;
                balBefore = balAtN;
                balAfter = balAtN1;
            } else {
                // No change N→N+1, try N+1→N+2
                const balAtN2 = BigInt((await getStakingPoolBalances(accountId, transfer.block_height + 2, [pool]))[pool] || '0');
                const diffForward2 = balAtN2 - balAtN1;
                if (diffForward2 !== 0n) {
                    recordBlock = transfer.block_height + 2;
                    balBefore = balAtN1;
                    balAfter = balAtN2;
                } else {
                    // No forward change found. Check backward: the pool balance may have
                    // dropped 1-2 blocks before the NEAR transfer arrived.
                    // Cross-contract calls: withdraw_all at block M → pool receipt at M+1 → NEAR arrives at M+1 or M+2
                    for (let back = 1; back <= 2; back++) {
                        const checkBlock = transfer.block_height - back;
                        const balAtPrev = BigInt((await getStakingPoolBalances(accountId, checkBlock, [pool]))[pool] || '0');
                        const balAtCheck = BigInt((await getStakingPoolBalances(accountId, checkBlock + 1, [pool]))[pool] || '0');
                        const diffBackward = balAtCheck - balAtPrev;
                        if (diffBackward !== 0n) {
                            recordBlock = checkBlock + 1;
                            balBefore = balAtPrev;
                            balAfter = balAtCheck;
                            break;
                        }
                    }
                }
            }

            if (recordBlock! !== undefined) {
                const blockTimestamp = await getBlockTimestamp(recordBlock!);
                const record: BalanceChangeRecord = {
                    block_height: recordBlock!,
                    block_timestamp: blockTimestamp ? new Date(Math.floor(blockTimestamp / 1_000_000)).toISOString() : null,
                    tx_hash: transfer.tx_hash,
                    tx_block: transfer.tx_block,
                    signer_id: transfer.signer_id,
                    receiver_id: transfer.receiver_id,
                    predecessor_id: transfer.predecessor_id,
                    token_id: pool,
                    receipt_id: transfer.receipt_id,
                    counterparty: pool,
                    amount: (balAfter! - balBefore!).toString(),
                    balance_before: balBefore!.toString(),
                    balance_after: balAfter!.toString()
                };

                history.records!.push(record);
                recordsAdded++;
                console.log(`    Added staking record at block ${recordBlock}: ${record.amount}`);
            }
        }
    }

    if (recordsAdded > 0) {
        saveHistoryAfterRepair(history, outputFile);
        console.log(`\nAdded ${recordsAdded} missing staking balance record(s)`);
    }

    return recordsAdded;
}

/**
 * Remove invalid synthetic staking "reward" records.
 *
 * This repairs data corrupted by a bug where gap filling incorrectly created
 * reward records at transaction blocks, attributing deposits/withdrawals as rewards.
 *
 * Criteria for removal:
 * - token_id is a staking pool (.pool pattern)
 * - tx_hash is null (synthetic entry)
 * - amount > 10 NEAR (real rewards are typically < 1 NEAR per epoch)
 */
export function repairInvalidStakingRewards(
    history: AccountHistory,
    outputFile: string
): number {
    if (!history.records || history.records.length === 0) {
        return 0;
    }

    const TEN_NEAR = BigInt('10000000000000000000000000'); // 10 NEAR in yoctoNEAR

    const originalCount = history.records.length;

    // Filter out invalid reward records
    history.records = history.records.filter(record => {
        // Keep all non-staking records
        if (!isStakingPool(record.token_id)) {
            return true;
        }

        // Keep records with tx_hash (real transactions)
        if (record.tx_hash !== null) {
            return true;
        }

        // For synthetic entries (tx_hash is null), check if amount is reasonable
        const amount = BigInt(record.amount);
        const absAmount = amount < 0n ? -amount : amount;

        // Remove if amount > 10 NEAR (unreasonable for a single epoch reward)
        if (absAmount > TEN_NEAR) {
            console.log(`  Removing invalid reward: ${record.token_id} at block ${record.block_height}, amount: ${record.amount}`);
            return false;
        }

        return true;
    });

    const removedCount = originalCount - history.records.length;

    if (removedCount > 0) {
        saveHistoryAfterRepair(history, outputFile);
        console.log(`Removed ${removedCount} invalid staking reward record(s)`);
    }

    return removedCount;
}

/**
 * Repair records with null block_timestamp by fetching the timestamp from the RPC.
 * Records with null timestamps cause downstream bugs (e.g. dates resolving to 1970-01-01).
 */
export async function repairNullTimestamps(
    history: AccountHistory,
    outputFile: string
): Promise<number> {
    if (!history.records || history.records.length === 0) {
        return 0;
    }

    const nullTimestampRecords = history.records.filter(r => r.block_timestamp === null);
    if (nullTimestampRecords.length === 0) {
        return 0;
    }

    // Deduplicate block heights to minimize RPC calls
    const uniqueBlocks = [...new Set(nullTimestampRecords.map(r => r.block_height))];
    const timestampCache = new Map<number, string | null>();

    for (const block of uniqueBlocks) {
        if (getStopSignal()) break;
        const ts = await getBlockTimestamp(block);
        if (ts) {
            timestampCache.set(block, new Date(Math.floor(ts / 1_000_000)).toISOString());
        }
    }

    let repaired = 0;
    for (const record of nullTimestampRecords) {
        const ts = timestampCache.get(record.block_height);
        if (ts) {
            record.block_timestamp = ts;
            repaired++;
        }
    }

    if (repaired > 0) {
        saveHistoryAfterRepair(history, outputFile);
        console.log(`Repaired ${repaired} record(s) with null timestamps`);
    }

    return repaired;
}

/**
 * Verify that a transaction's balance changes match the expected changes
 */
function verifyTransactionConnectivity(
    transaction: TransactionEntry,
    previousTransaction: TransactionEntry | null
): VerificationResult {
    const result: VerificationResult = {
        valid: true,
        errors: []
    };

    if (!previousTransaction) {
        return result; // First transaction, nothing to verify against
    }

    // Verify NEAR balance connectivity
    const expectedStartNear = previousTransaction.balanceAfter?.near || '0';
    const actualStartNear = transaction.balanceBefore?.near || '0';

    if (expectedStartNear !== actualStartNear) {
        result.valid = false;
        result.errors.push({
            type: 'near_balance_mismatch',
            expected: expectedStartNear,
            actual: actualStartNear,
            message: `NEAR balance mismatch: expected ${expectedStartNear} but got ${actualStartNear}`
        });
    }

    // Verify fungible token balances connectivity
    const prevTokens = previousTransaction.balanceAfter?.fungibleTokens || {};
    const currTokens = transaction.balanceBefore?.fungibleTokens || {};
    const allTokens = new Set([...Object.keys(prevTokens), ...Object.keys(currTokens)]);

    for (const token of allTokens) {
        const expected = prevTokens[token] || '0';
        const actual = currTokens[token] || '0';
        if (expected !== actual) {
            result.valid = false;
            result.errors.push({
                type: 'token_balance_mismatch',
                token,
                expected,
                actual,
                message: `Token ${token} balance mismatch: expected ${expected} but got ${actual}`
            });
        }
    }

    // Verify intents token balances connectivity
    const prevIntents = previousTransaction.balanceAfter?.intentsTokens || {};
    const currIntents = transaction.balanceBefore?.intentsTokens || {};
    const allIntents = new Set([...Object.keys(prevIntents), ...Object.keys(currIntents)]);

    for (const token of allIntents) {
        const expected = prevIntents[token] || '0';
        const actual = currIntents[token] || '0';
        if (expected !== actual) {
            result.valid = false;
            result.errors.push({
                type: 'intents_balance_mismatch',
                token,
                expected,
                actual,
                message: `Intents token ${token} balance mismatch: expected ${expected} but got ${actual}`
            });
        }
    }

    return result;
}

/**
 * Check if a transaction entry is a staking-only entry (synthetic staking reward)
 * Staking-only entries don't track NEAR/FT/intents balances and should be excluded from gap detection
 */
export function isStakingOnlyEntry(tx: TransactionEntry): boolean {
    // Staking-only entries have:
    // - No transaction hashes (synthetic entry)
    // - stakingChanged in changes
    // - near balance of '0' (not tracked)
    const hasNoTxHashes = !tx.transactionHashes || tx.transactionHashes.length === 0;
    const hasStakingChanges = Boolean(tx.changes?.stakingChanged && Object.keys(tx.changes.stakingChanged).length > 0);
    const hasNoOtherChanges = !tx.changes?.nearChanged && 
        Object.keys(tx.changes?.tokensChanged || {}).length === 0 &&
        Object.keys(tx.changes?.intentsChanged || {}).length === 0;
    
    return hasNoTxHashes && hasStakingChanges && hasNoOtherChanges;
}

// Note: detectGaps is now imported from './gap-detection.js' module

/**
 * Extract FT and intents tokens from transaction transfers.
 * 
 * Scans through transfer details and extracts unique token contract IDs
 * for fungible tokens (FT) and multi-tokens (intents).
 * 
 * @param transfers - Array of transfer details from a transaction
 * @returns Object containing Sets of unique FT and intents token IDs
 * 
 * @example
 * const txInfo = await findBalanceChangingTransaction(accountId, block);
 * const { ftTokens, intentsTokens } = extractTokensFromTransfers(txInfo.transfers);
 * // ftTokens: Set(['arizcredits.near', 'wrap.near'])
 * // intentsTokens: Set(['nep141:wrap.near'])
 */
function extractTokensFromTransfers(transfers: TransferDetail[]): {
    ftTokens: Set<string>;
    intentsTokens: Set<string>;
} {
    const ftTokens = new Set<string>(
        (transfers || [])
            .filter(t => t.type === 'ft' && t.tokenId)
            .map(t => t.tokenId!)
    );
    
    const intentsTokens = new Set<string>(
        (transfers || [])
            .filter(t => t.type === 'mt' && t.tokenId)
            .map(t => t.tokenId!)
    );
    
    return { ftTokens, intentsTokens };
}

/**
 * Enrich balance snapshots with FT/intents tokens discovered from transfers.
 * 
 * This ensures balance snapshots include all tokens that had transfers in the transaction.
 * Mutates the balanceChange object in place by:
 * - Enriching startBalance and endBalance with discovered tokens
 * - Recalculating tokensChanged and intentsChanged with the enriched balances
 * 
 * @param accountId - The account to query balances for
 * @param blockHeight - The block height where the balance change occurred
 * @param balanceChange - The balance change object to enrich (mutated in place)
 * @param discoveredTokens - Sets of FT and intents token IDs discovered from transfers
 * 
 * @example
 * const txInfo = await findBalanceChangingTransaction(accountId, block);
 * const tokens = extractTokensFromTransfers(txInfo.transfers);
 * await enrichBalancesWithDiscoveredTokens(accountId, block, balanceChange, tokens);
 * // balanceChange.startBalance and endBalance now include discovered FT tokens
 */
async function enrichBalancesWithDiscoveredTokens(
    accountId: string,
    blockHeight: number,
    balanceChange: BalanceChanges,
    discoveredTokens: { ftTokens: Set<string>; intentsTokens: Set<string> }
): Promise<void> {
    const { ftTokens, intentsTokens } = discoveredTokens;

    if (ftTokens.size === 0 && intentsTokens.size === 0) {
        return;
    }

    // IMPORTANT: FT and MT token balance changes appear at block N+1, not block N
    // NEAR balance changes appear at block N (the transaction block)
    // So we query FT/MT at blocks N and N+1 to capture the change

    // Enrich balance snapshots
    if (balanceChange.startBalance) {
        balanceChange.startBalance = await enrichBalanceSnapshot(
            accountId,
            blockHeight,  // FT/MT balances BEFORE the change (at block N)
            balanceChange.startBalance,
            Array.from(ftTokens),
            Array.from(intentsTokens)
        );
    }

    if (balanceChange.endBalance) {
        balanceChange.endBalance = await enrichBalanceSnapshot(
            accountId,
            blockHeight + 1,  // FT/MT balances AFTER the change (at block N+1)
            balanceChange.endBalance,
            Array.from(ftTokens),
            Array.from(intentsTokens)
        );
    }

    // Normalize and recalculate changes with enriched balances
    if (balanceChange.startBalance && balanceChange.endBalance) {
        // Normalize snapshots to ensure both have the same token keys
        const { before: normalizedStart, after: normalizedEnd } = normalizeBalanceSnapshots(
            balanceChange.startBalance,
            balanceChange.endBalance
        );
        balanceChange.startBalance = normalizedStart;
        balanceChange.endBalance = normalizedEnd;

        const updatedChanges = detectBalanceChanges(normalizedStart, normalizedEnd);
        balanceChange.tokensChanged = updatedChanges.tokensChanged;
        balanceChange.intentsChanged = updatedChanges.intentsChanged;
    }
}

/**
 * Combined transaction block info from any API source
 */
interface CombinedTransactionBlock {
    blockHeight: number;
    source: 'nearblocks' | 'intents' | 'pikespeak' | 'fastnear';
    tokenIds?: string[];  // For intents/pikespeak transactions
}

/**
 * Fetch transaction blocks from all available APIs within a specific block range.
 * Returns blocks sorted by height (highest first for backward search, lowest first for forward).
 */
async function fetchTransactionBlocksFromAPIs(
    accountId: string,
    options: {
        afterBlock?: number;   // Only include blocks > afterBlock
        beforeBlock?: number;  // Only include blocks < beforeBlock  
        maxBlocks?: number;    // Maximum number of blocks to return
        direction?: 'forward' | 'backward';
    } = {}
): Promise<CombinedTransactionBlock[]> {
    const { afterBlock, beforeBlock, maxBlocks, direction = 'backward' } = options;
    
    const allKnownBlocks: CombinedTransactionBlock[] = [];
    const seenBlockHeights = new Set<number>();
    
    const rangeDesc = afterBlock || beforeBlock
        ? ` (range: ${afterBlock ?? 0} - ${beforeBlock ?? 'latest'})`
        : '';

    // Collect from FastNear TX API (free, comprehensive, no key required)
    if (isFastNearTxAvailable()) {
        console.log(`  Fetching from FastNear TX API${rangeDesc}...`);

        try {
            const fastNearBlocks = await getAllFastNearTxTransactionBlocks(accountId, {
                afterBlock,
                beforeBlock,
            });

            for (const block of fastNearBlocks) {
                if (!seenBlockHeights.has(block.blockHeight)) {
                    seenBlockHeights.add(block.blockHeight);
                    allKnownBlocks.push({
                        blockHeight: block.blockHeight,
                        source: 'fastnear'
                    });
                }
            }
            console.log(`    Found ${fastNearBlocks.length} blocks from FastNear TX`);
        } catch (error: any) {
            console.warn(`    FastNear TX API error: ${error.message}`);
        }
    }

    // Collect from NearBlocks API
    if (isNearBlocksAvailable()) {
        console.log(`  Fetching from NearBlocks API${rangeDesc}...`);
        
        try {
            const maxPages = maxBlocks ? Math.ceil(maxBlocks / 25) + 10 : undefined;
            const knownBlocks = await getAllTransactionBlocks(accountId, {
                afterBlock,
                beforeBlock,
                maxPages
            });
            
            for (const block of knownBlocks) {
                // Apply range filter (NearBlocks already supports this but double-check)
                if (afterBlock !== undefined && block.blockHeight <= afterBlock) continue;
                if (beforeBlock !== undefined && block.blockHeight >= beforeBlock) continue;
                
                if (!seenBlockHeights.has(block.blockHeight)) {
                    seenBlockHeights.add(block.blockHeight);
                    allKnownBlocks.push({
                        blockHeight: block.blockHeight,
                        source: 'nearblocks'
                    });
                }
            }
            console.log(`    Found ${knownBlocks.length} blocks from NearBlocks`);
        } catch (error: any) {
            console.warn(`    NearBlocks API error: ${error.message}`);
        }
    }
    
    // Collect from Intents Explorer API
    if (isIntentsExplorerAvailable()) {
        console.log(`  Fetching from Intents Explorer API${rangeDesc}...`);
        
        try {
            const maxPages = maxBlocks ? Math.ceil(maxBlocks / 25) + 10 : undefined;
            const intentsBlocks = await getAllIntentsTransactionBlocks(accountId, {
                afterBlock,
                beforeBlock,
                maxPages
            });
            
            let newIntentsBlocks = 0;
            for (const block of intentsBlocks) {
                // Apply range filter
                if (afterBlock !== undefined && block.blockHeight <= afterBlock) continue;
                if (beforeBlock !== undefined && block.blockHeight >= beforeBlock) continue;
                
                if (!seenBlockHeights.has(block.blockHeight)) {
                    seenBlockHeights.add(block.blockHeight);
                    allKnownBlocks.push({
                        blockHeight: block.blockHeight,
                        source: 'intents',
                        tokenIds: block.tokenIds
                    });
                    newIntentsBlocks++;
                }
            }
            console.log(`    Found ${intentsBlocks.length} blocks from Intents Explorer (${newIntentsBlocks} new)`);
        } catch (error: any) {
            console.warn(`    Intents Explorer API error: ${error.message}`);
        }
    }
    
    // Collect from Pikespeak API
    if (isPikespeakAvailable()) {
        console.log(`  Fetching from Pikespeak API${rangeDesc}...`);
        
        try {
            const maxEvents = maxBlocks ? maxBlocks * 5 : undefined;
            const pikespeakBlocks = await getAllPikespeakTransactionBlocks(accountId, {
                afterBlock,
                beforeBlock,
                maxEvents
            });
            
            let newPikespeakBlocks = 0;
            for (const block of pikespeakBlocks) {
                // Apply range filter (Pikespeak module already filters but double-check)
                if (afterBlock !== undefined && block.blockHeight <= afterBlock) continue;
                if (beforeBlock !== undefined && block.blockHeight >= beforeBlock) continue;
                
                if (!seenBlockHeights.has(block.blockHeight)) {
                    seenBlockHeights.add(block.blockHeight);
                    const tokenIds = block.token ? [block.token] : undefined;
                    allKnownBlocks.push({
                        blockHeight: block.blockHeight,
                        source: 'pikespeak',
                        tokenIds
                    });
                    newPikespeakBlocks++;
                }
            }
            console.log(`    Found ${pikespeakBlocks.length} blocks from Pikespeak (${newPikespeakBlocks} new)`);
        } catch (error: any) {
            console.warn(`    Pikespeak API error: ${error.message}`);
        }
    }
    
    // Sort by block height based on direction
    if (direction === 'backward') {
        allKnownBlocks.sort((a, b) => b.blockHeight - a.blockHeight);
    } else {
        allKnownBlocks.sort((a, b) => a.blockHeight - b.blockHeight);
    }
    
    // Limit to maxBlocks if specified
    if (maxBlocks && allKnownBlocks.length > maxBlocks) {
        return allKnownBlocks.slice(0, maxBlocks);
    }
    
    return allKnownBlocks;
}

/**
 * Process API-discovered blocks and add balance changes to history.
 * Returns the number of new transactions added.
 */
async function processDiscoveredBlocks(
    accountId: string,
    history: AccountHistory,
    outputFile: string,
    blocks: CombinedTransactionBlock[],
    maxTransactions: number
): Promise<number> {
    let transactionsFound = 0;
    const existingBlocks = new Set(history.transactions.map(t => t.block));
    
    // Filter out already processed blocks
    const newBlocks = blocks.filter(b => !existingBlocks.has(b.blockHeight));
    
    if (newBlocks.length === 0) {
        return 0;
    }
    
    console.log(`  Processing ${Math.min(newBlocks.length, maxTransactions)} blocks...`);
    
    for (const txBlock of newBlocks) {
        if (getStopSignal()) {
            console.log('Stop signal received, saving progress...');
            history.updatedAt = new Date().toISOString();
            saveHistory(outputFile, history);
            break;
        }
        
        if (transactionsFound >= maxTransactions) {
            break;
        }
        
        // Clear cache periodically
        if (transactionsFound % 10 === 0) {
            clearBalanceCache();
        }
        
        try {
            // First, find the transaction details to discover which tokens changed
            const txInfo = await findBalanceChangingTransaction(accountId, txBlock.blockHeight);

            // Where the transaction's receipts finished touching the account.
            // Its NEAR effect is read up to there — but never into the next
            // known transaction, whose effect is its own. Found without its
            // receipts (block data unavailable), it is read a fixed window later.
            const nextKnownBlock = [...blocks.map(b => b.blockHeight), ...history.transactions.map(t => t.block)]
                .filter(h => h > txBlock.blockHeight)
                .reduce((min, h) => (min === undefined || h < min ? h : min), undefined as number | undefined);
            const nearSettleBlock = settleBlockFor(txBlock.blockHeight, txInfo.transfers || [], nextKnownBlock, RECEIPT_SETTLE_WINDOW);
            
            // Determine which tokens changed from the transfers
            const changedIntentsTokens = new Set<string>();
            const changedFungibleTokens = new Set<string>();
            
            for (const transfer of txInfo.transfers || []) {
                if (transfer.type === 'mt' && transfer.tokenId) {
                    changedIntentsTokens.add(transfer.tokenId);
                } else if (transfer.type === 'ft' && transfer.tokenId) {
                    changedFungibleTokens.add(transfer.tokenId);
                }
            }
            
            // Merge with API-provided tokenIds if available
            if (txBlock.tokenIds && txBlock.tokenIds.length > 0) {
                txBlock.tokenIds.forEach(t => changedIntentsTokens.add(t));
            }
            
            // Get balance changes at this specific block, querying only the tokens that changed
            // If no token changes detected, pass empty array to avoid querying all tokens
            const intentsTokensToCheck = changedIntentsTokens.size > 0 ? Array.from(changedIntentsTokens) : null;
            const fungibleTokensToCheck = changedFungibleTokens.size > 0 ? Array.from(changedFungibleTokens) : null;
            
            const balanceChange = await getBalanceChangesAtBlock(
                accountId, 
                txBlock.blockHeight,
                fungibleTokensToCheck,
                intentsTokensToCheck,
                undefined,
                nearSettleBlock
            );
            
            if (!balanceChange.hasChanges) {
                // No balance changes for tracked tokens
                continue;
            }
            
            // Create transaction entry
            const entry: TransactionEntry = {
                block: txBlock.blockHeight,
                transactionBlock: txInfo.transactionBlock,
                timestamp: txInfo.blockTimestamp,
                transactionHashes: txInfo.transactionHashes,
                transactions: txInfo.transactions,
                transfers: txInfo.transfers,
                balanceBefore: balanceChange.startBalance,
                balanceAfter: balanceChange.endBalance,
                changes: {
                    nearChanged: balanceChange.nearChanged,
                    nearDiff: balanceChange.nearDiff,
                    tokensChanged: balanceChange.tokensChanged,
                    intentsChanged: balanceChange.intentsChanged
                }
            };

            // Enrich with staking pool balances if this is a staking deposit/withdrawal
            await enrichWithStakingPoolBalances(accountId, entry, history.stakingPools);

            // Add to history
            history.transactions.push(entry);
            transactionsFound++;
            
            const sourceLabel = txBlock.source !== 'nearblocks' ? ` (${txBlock.source})` : '';
            console.log(`    Added transaction at block ${txBlock.blockHeight}${sourceLabel}`);
            
            // Update metadata
            const allBlocks = history.transactions.map(t => t.block);
            history.metadata.firstBlock = Math.min(...allBlocks);
            history.metadata.lastBlock = Math.max(...allBlocks);
            history.metadata.totalTransactions = history.transactions.length;
            history.updatedAt = new Date().toISOString();
            
            // Save progress periodically
            if (transactionsFound % 5 === 0) {
                saveHistory(outputFile, history);
            }
        } catch (error: any) {
            if (error.message.includes('rate limit') || error.message.includes('Operation cancelled')) {
                console.log(`Error during processing: ${error.message}`);
                history.updatedAt = new Date().toISOString();
                saveHistory(outputFile, history);
                break;
            }
            console.warn(`Error processing block ${txBlock.blockHeight}: ${error.message}`);
        }
    }
    
    return transactionsFound;
}

/**
 * Reconcile a gap where no transactions were found.
 * This happens when the gap is caused by incomplete token tracking in stored data.
 * Re-fetches balances for the transactions at gap boundaries with a complete token list.
 * Returns true if the gap was resolved by reconciliation.
 */
async function reconcileGap(
    accountId: string,
    history: AccountHistory,
    outputFile: string,
    gap: Gap
): Promise<boolean> {
    console.log(`  Reconciling gap: checking if balance data is incomplete...`);
    
    // Get all tokens tracked across the entire history
    const allFungibleTokens = new Set<string>();
    const allIntentsTokens = new Set<string>();
    
    for (const tx of history.transactions) {
        if (tx.balanceBefore?.fungibleTokens) {
            Object.keys(tx.balanceBefore.fungibleTokens).forEach(t => allFungibleTokens.add(t));
        }
        if (tx.balanceAfter?.fungibleTokens) {
            Object.keys(tx.balanceAfter.fungibleTokens).forEach(t => allFungibleTokens.add(t));
        }
        if (tx.balanceBefore?.intentsTokens) {
            Object.keys(tx.balanceBefore.intentsTokens).forEach(t => allIntentsTokens.add(t));
        }
        if (tx.balanceAfter?.intentsTokens) {
            Object.keys(tx.balanceAfter.intentsTokens).forEach(t => allIntentsTokens.add(t));
        }
    }
    
    const ftTokens = [...allFungibleTokens];
    const intentTokens = [...allIntentsTokens];
    
    // Find the transactions at the gap boundaries
    const prevTx = history.transactions.find(tx => tx.block === gap.startBlock);
    const nextTx = history.transactions.find(tx => tx.block === gap.endBlock);
    
    if (!prevTx || !nextTx) {
        console.log(`    Could not find boundary transactions`);
        return false;
    }
    
    try {
        // Re-fetch balance at the end of prevTx (balanceAfter)
        console.log(`    Re-fetching balance at block ${gap.startBlock}...`);
        const newBalanceAfterPrev = await getAllBalances(accountId, gap.startBlock, ftTokens, intentTokens);
        
        // Re-fetch balance at the start of nextTx (balanceBefore)
        // Note: balanceBefore is the state just before the transaction, so we use block - 1
        console.log(`    Re-fetching balance at block ${gap.endBlock - 1}...`);
        const newBalanceBeforeNext = await getAllBalances(accountId, gap.endBlock - 1, ftTokens, intentTokens);
        
        // Check if the re-fetched balances match (no actual gap)
        const nearMatches = newBalanceAfterPrev.near === newBalanceBeforeNext.near;
        
        let ftMatches = true;
        for (const token of ftTokens) {
            const prevVal = newBalanceAfterPrev.fungibleTokens?.[token] || '0';
            const nextVal = newBalanceBeforeNext.fungibleTokens?.[token] || '0';
            if (prevVal !== nextVal) {
                ftMatches = false;
                break;
            }
        }
        
        let intentsMatches = true;
        for (const token of intentTokens) {
            const prevVal = newBalanceAfterPrev.intentsTokens?.[token] || '0';
            const nextVal = newBalanceBeforeNext.intentsTokens?.[token] || '0';
            if (prevVal !== nextVal) {
                intentsMatches = false;
                break;
            }
        }
        
        if (nearMatches && ftMatches && intentsMatches) {
            // The balances actually match - update the stored data
            console.log(`    Gap resolved: balances match after re-fetch with complete token list`);
            
            // Update prevTx.balanceAfter
            prevTx.balanceAfter = newBalanceAfterPrev;
            
            // Update nextTx.balanceBefore  
            nextTx.balanceBefore = newBalanceBeforeNext;
            
            // Save the updated history
            history.updatedAt = new Date().toISOString();
            saveHistory(outputFile, history);
            
            return true;
        } else {
            console.log(`    Gap is real: balances differ even with complete token list`);
            if (!nearMatches) console.log(`      NEAR: ${newBalanceAfterPrev.near} vs ${newBalanceBeforeNext.near}`);
            return false;
        }
    } catch (error: any) {
        console.log(`    Error reconciling gap: ${error.message}`);
        return false;
    }
}

/**
 * Fill a single gap using binary search.
 * Returns the number of transactions found and added.
 */
async function fillGapWithBinarySearch(
    accountId: string,
    history: AccountHistory,
    outputFile: string,
    gap: Gap,
    maxTransactions: number
): Promise<number> {
    const searchStart = gap.startBlock;  // Start from the last known good block to detect changes at gap boundary
    const searchEnd = gap.endBlock - 1;
    
    if (searchStart > searchEnd) {
        return 0;
    }
    
    // Extract which assets changed in this gap
    const changedAssets = gap.verification.errors.reduce((acc, err) => {
        if (err.type === 'near_balance_mismatch') acc.near = true;
        if (err.type === 'token_balance_mismatch' && err.token) acc.tokens.push(err.token);
        if (err.type === 'intents_balance_mismatch' && err.token) acc.intents.push(err.token);
        return acc;
    }, { near: false, tokens: [] as string[], intents: [] as string[] });
    
    console.log(`  Binary search: blocks ${searchStart} - ${searchEnd}`);
    console.log(`    Assets changed: NEAR=${changedAssets.near}, FT=${changedAssets.tokens.length}, Intents=${changedAssets.intents.length}`);
    
    let currentStart = searchStart;
    let currentEnd = searchEnd;
    let totalFound = 0;
    
    while (currentStart <= currentEnd && totalFound < maxTransactions) {
        if (getStopSignal()) break;
        
        // Clear cache periodically
        if (totalFound % 10 === 0) {
            clearBalanceCache();
        }
        
        let balanceChange: BalanceChanges;
        try {
            balanceChange = await findLatestBalanceChangingBlock(
                accountId,
                currentStart,
                currentEnd,
                changedAssets.tokens.length > 0 ? changedAssets.tokens : null,
                changedAssets.intents.length > 0 ? changedAssets.intents : null,
                changedAssets.near
            );
        } catch (error: any) {
            if (error.message.includes('rate limit') || error.message.includes('Operation cancelled')) {
                console.log(`    Error during binary search: ${error.message}`);
                break;
            }
            throw error;
        }
        
        if (!balanceChange.hasChanges || !balanceChange.block) {
            break;
        }
        
        // Check for duplicate
        const existingEntry = history.transactions.find(t => t.block === balanceChange.block);
        if (existingEntry) {
            currentEnd = balanceChange.block! - 1;
            continue;
        }
        
        // Find transaction details
        const txInfo = await findBalanceChangingTransaction(accountId, balanceChange.block);
        
        // Extract FT and intents tokens from discovered transfers and enrich balance snapshots
        const discoveredTokens = extractTokensFromTransfers(txInfo.transfers);
        await enrichBalancesWithDiscoveredTokens(accountId, balanceChange.block, balanceChange, discoveredTokens);
        
        // Create transaction entry
        const entry: TransactionEntry = {
            block: balanceChange.block,
            transactionBlock: txInfo.transactionBlock,
            timestamp: txInfo.blockTimestamp,
            transactionHashes: txInfo.transactionHashes,
            transactions: txInfo.transactions,
            transfers: txInfo.transfers,
            balanceBefore: balanceChange.startBalance,
            balanceAfter: balanceChange.endBalance,
            changes: {
                nearChanged: balanceChange.nearChanged,
                nearDiff: balanceChange.nearDiff,
                tokensChanged: balanceChange.tokensChanged,
                intentsChanged: balanceChange.intentsChanged
            }
        };

        // Enrich with staking pool balances if this is a staking deposit/withdrawal
        await enrichWithStakingPoolBalances(accountId, entry, history.stakingPools);

        history.transactions.push(entry);
        totalFound++;
        
        console.log(`    Found transaction at block ${balanceChange.block}`);
        
        // Update metadata
        const allBlocks = history.transactions.map(t => t.block);
        history.metadata.firstBlock = Math.min(...allBlocks);
        history.metadata.lastBlock = Math.max(...allBlocks);
        history.metadata.totalTransactions = history.transactions.length;
        
        // Save periodically
        if (totalFound % 5 === 0) {
            history.updatedAt = new Date().toISOString();
            saveHistory(outputFile, history);
        }
        
        // Continue searching in remaining range
        currentEnd = balanceChange.block - 1;
    }
    
    return totalFound;
}

/**
 * Fill a single gap - first try APIs, then binary search.
 * Returns the number of transactions found and added.
 */
async function fillGap(
    accountId: string,
    history: AccountHistory,
    outputFile: string,
    gap: Gap,
    maxTransactions: number
): Promise<number> {
    console.log(`\nFilling gap: blocks ${gap.startBlock} - ${gap.endBlock}`);
    
    let totalFound = 0;
    
    // 1. First try fetching from APIs with block range constraint
    const apiBlocks = await fetchTransactionBlocksFromAPIs(accountId, {
        afterBlock: gap.startBlock,
        beforeBlock: gap.endBlock,
        maxBlocks: maxTransactions
    });
    
    if (apiBlocks.length > 0) {
        console.log(`  Found ${apiBlocks.length} potential blocks from APIs`);
        const apiFound = await processDiscoveredBlocks(
            accountId,
            history,
            outputFile,
            apiBlocks,
            maxTransactions - totalFound
        );
        totalFound += apiFound;
        
        if (totalFound >= maxTransactions) {
            return totalFound;
        }
    }
    
    // 2. Re-detect if gap still exists after API processing
    //    (The gap may have been partially or fully filled)
    history.transactions.sort((a, b) => a.block - b.block);
    const gapAnalysis = detectGaps(history.transactions);
    
    // Find the remaining gap in this range
    const remainingGap = gapAnalysis.internalGaps.find(g => 
        g.startBlock >= gap.startBlock && g.endBlock <= gap.endBlock
    );
    
    if (!remainingGap) {
        // Gap is fully filled
        return totalFound;
    }
    
    // 3. Binary search for remaining transactions
    if (!getStopSignal() && totalFound < maxTransactions) {
        console.log(`  Gap partially filled, continuing with binary search...`);
        const binaryFound = await fillGapWithBinarySearch(
            accountId,
            history,
            outputFile,
            remainingGap,
            maxTransactions - totalFound
        );
        totalFound += binaryFound;
        
        // 4. If binary search found nothing, try to reconcile the gap
        //    This handles cases where the gap is due to incomplete token tracking
        if (binaryFound === 0 && !getStopSignal()) {
            const reconciled = await reconcileGap(accountId, history, outputFile, remainingGap);
            if (reconciled) {
                // Gap was resolved by reconciliation (data was incomplete, not missing transactions)
                // Return 0 found but the gap is now closed
                return totalFound;
            }
        }
    }
    
    return totalFound;
}

/**
 * Fill gaps in transaction history.
 * Uses the gap-detection module to identify gaps, then fills them.
 */
async function fillGaps(
    history: AccountHistory,
    outputFile: string,
    maxTransactionsToFill: number = 50
): Promise<number> {
    // Sort transactions before analysis
    history.transactions.sort((a, b) => a.block - b.block);
    
    // Use the module's detectGaps function
    const gapAnalysis = detectGaps(history.transactions);
    
    if (gapAnalysis.isComplete) {
        console.log('No gaps detected in transaction history');
        return 0;
    }
    
    const totalGaps = gapAnalysis.internalGaps.length + 
        (gapAnalysis.gapToCreation ? 1 : 0) + 
        (gapAnalysis.gapToPresent ? 1 : 0);
    
    console.log(`\n=== Detected ${totalGaps} gap(s) in transaction history ===`);
    console.log(`  Internal gaps: ${gapAnalysis.internalGaps.length}`);
    if (gapAnalysis.gapToCreation) console.log(`  Gap to creation: yes (before block ${gapAnalysis.gapToCreation.endBlock})`);
    if (gapAnalysis.gapToPresent) console.log(`  Gap to present: yes (after block ${gapAnalysis.gapToPresent.startBlock})`);
    
    let totalFilled = 0;
    
    // 1. Fill internal gaps first (highest priority)
    for (const gap of gapAnalysis.internalGaps) {
        if (getStopSignal() || totalFilled >= maxTransactionsToFill) break;
        
        const filled = await fillGap(
            history.accountId,
            history,
            outputFile,
            gap,
            maxTransactionsToFill - totalFilled
        );
        totalFilled += filled;
    }
    
    // Save and return - gap to creation/present are handled by main search
    if (totalFilled > 0) {
        history.transactions.sort((a, b) => a.block - b.block);
        saveHistory(outputFile, history);
    }
    
    return totalFilled;
}

/**
 * Enrich existing transactions with transfer details if missing
 * This fetches transfer counterparty information for transactions that don't have it
 */
async function enrichTransactionsWithTransfers(
    history: AccountHistory,
    outputFile: string,
    maxToEnrich: number = 50
): Promise<number> {
    // Helper to check if transfers are missing for a balance change type
    const hasMissingTransfers = (tx: TransactionEntry): boolean => {
        if (!tx.changes || !tx.transfers) return false;
        
        // Check if FT balance changed but no FT transfer was captured
        const ftChanges = Object.keys(tx.changes.tokensChanged || {});
        if (ftChanges.length > 0) {
            const hasFtTransfer = tx.transfers.some(t => t.type === 'ft');
            if (!hasFtTransfer) return true;
        }
        
        // Check if MT balance changed but no MT transfer was captured  
        const mtChanges = Object.keys(tx.changes.intentsChanged || {});
        if (mtChanges.length > 0) {
            const hasMtTransfer = tx.transfers.some(t => t.type === 'mt');
            if (!hasMtTransfer) return true;
        }
        
        return false;
    };
    
    // Find transactions that haven't been attempted for enrichment yet
    // tx.transfers === undefined means never attempted
    // tx.transfers === [] means attempted but found nothing (don't retry unless balance changes suggest missing transfers)
    // Also re-enrich if FT/MT balance changed but no corresponding transfer was captured
    const transactionsToEnrich = history.transactions.filter(tx => {
        const neverAttempted = tx.transfers === undefined;
        const hasBalanceChanges = tx.changes && (
            tx.changes.nearChanged ||
            Object.keys(tx.changes.tokensChanged || {}).length > 0 ||
            Object.keys(tx.changes.intentsChanged || {}).length > 0
        );
        const missingTransfers = hasMissingTransfers(tx);
        return (neverAttempted && hasBalanceChanges) || missingTransfers;
    });
    
    if (transactionsToEnrich.length === 0) {
        console.log('All transactions with balance changes already have transfer details (or attempted)');
        return 0;
    }
    
    console.log(`\nFound ${transactionsToEnrich.length} transaction(s) without transfer details`);
    
    let enriched = 0;
    for (const tx of transactionsToEnrich) {
        if (enriched >= maxToEnrich) {
            console.log(`Reached max enrichment limit (${maxToEnrich})`);
            break;
        }
        
        if (getStopSignal()) {
            break;
        }
        
        try {
            console.log(`Enriching transaction at block ${tx.block}...`);
            // Pass the NEAR balance before this block for gas reward calculation
            const nearBalanceBefore = tx.balanceBefore?.near ? BigInt(tx.balanceBefore.near) : undefined;
            const txInfo = await findBalanceChangingTransaction(history.accountId, tx.block, nearBalanceBefore);
            
            if (txInfo && txInfo.transfers && txInfo.transfers.length > 0) {
                tx.transfers = txInfo.transfers;
                enriched++;
                
                // Save progress every 5 enrichments
                if (enriched % 5 === 0) {
                    history.updatedAt = new Date().toISOString();
                    saveHistory(outputFile, history);
                }
            } else {
                // Mark as attempted even if no transfers found to avoid retrying
                // Set to empty array to indicate we tried but found nothing
                if (!tx.transfers) {
                    tx.transfers = [];
                }
            }
        } catch (error: any) {
            if (error.message.includes('rate limit') || error.message.includes('Operation cancelled')) {
                console.log(`Error during enrichment: ${error.message}`);
                break;
            }
            console.log(`Warning: Could not enrich transaction at block ${tx.block}: ${error.message}`);
        }
    }
    
    if (enriched > 0) {
        history.updatedAt = new Date().toISOString();
        saveHistory(outputFile, history);
    }
    
    return enriched;
}

/**
 * Enrich existing transactions with transaction block if missing
 * This fetches the transaction block for transactions that have transactionBlock as null
 */
async function enrichTransactionsWithTransactionBlock(
    history: AccountHistory,
    outputFile: string,
    maxToEnrich: number = 100
): Promise<number> {
    // Find transactions that need transaction block enrichment
    // Only enrich transactions that have actual transaction hashes (not synthetic staking entries)
    const transactionsToEnrich = history.transactions.filter(tx => {
        const needsEnrichment = tx.transactionBlock === null || tx.transactionBlock === undefined;
        const hasTransactionHashes = tx.transactionHashes && tx.transactionHashes.length > 0;
        return needsEnrichment && hasTransactionHashes;
    });
    
    if (transactionsToEnrich.length === 0) {
        console.log('All transactions already have transaction block information');
        return 0;
    }
    
    console.log(`\nFound ${transactionsToEnrich.length} transaction(s) without transaction block information`);
    
    let enriched = 0;
    for (const tx of transactionsToEnrich) {
        if (enriched >= maxToEnrich) {
            console.log(`Reached max enrichment limit (${maxToEnrich})`);
            break;
        }
        
        if (getStopSignal()) {
            break;
        }
        
        try {
            console.log(`Enriching transaction block for block ${tx.block}...`);
            const txInfo = await findBalanceChangingTransaction(history.accountId, tx.block);
            
            if (txInfo && txInfo.transactionBlock !== null && txInfo.transactionBlock !== undefined) {
                tx.transactionBlock = txInfo.transactionBlock;
                enriched++;
                
                // Save progress every 5 enrichments
                if (enriched % 5 === 0) {
                    history.updatedAt = new Date().toISOString();
                    saveHistory(outputFile, history);
                    console.log(`  Saved progress: ${enriched} transactions enriched...`);
                }
            }
        } catch (error: any) {
            if (error.message.includes('rate limit') || error.message.includes('Operation cancelled')) {
                console.log(`Error during enrichment: ${error.message}`);
                break;
            }
            console.log(`Warning: Could not enrich transaction at block ${tx.block}: ${error.message}`);
        }
    }
    
    if (enriched > 0) {
        history.updatedAt = new Date().toISOString();
        saveHistory(outputFile, history);
        console.log(`\nEnriched ${enriched} transaction(s) with transaction block information`);
    }
    
    return enriched;
}

/**
 * Get accounting history for an account
 * 
 * Flow:
 * 1. Load existing history
 * 2. If history exists:
 *    a. Detect gaps (internal gaps, gap to creation, gap to present)
 *    b. Fill internal gaps first (API + binary search for each gap)
 *    c. Look for new data (after lastBlock) - gap to present
 *    d. Look for old data (before firstBlock) - gap to creation  
 * 3. If no history: fetch from APIs first, then binary search
 * 4. Enrichment phase (transfer details, transaction blocks)
 * 5. Staking rewards collection
 */
export async function getAccountHistory(options: GetAccountHistoryOptions): Promise<AccountHistory> {
    const {
        accountId,
        outputFile,
        direction = 'backward',
        startBlock,
        endBlock,
        stakingOnly = false
    } = options;
    
    // maxTransactions: 0 means "unlimited" (fetch all available)
    let maxTransactions = options.maxTransactions === 0 ? Infinity : (options.maxTransactions ?? 100);

    console.log(`\n=== Getting accounting history for ${accountId} ===`);
    console.log(`Direction: ${direction}`);
    console.log(`Output file: ${outputFile}`);
    if (maxTransactions === Infinity) {
        console.log(`Max transactions: unlimited`);
    }
    if (stakingOnly) {
        console.log(`Mode: staking rewards collection only`);
    }

    // Load existing history
    let history = loadExistingHistory(outputFile);
    
    if (!history) {
        history = {
            accountId,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            transactions: [],
            metadata: {
                firstBlock: null,
                lastBlock: null,
                totalTransactions: 0
            }
        };
    }

    // Get current block height
    const currentBlock = await getCurrentBlockHeight();
    console.log(`Current block height: ${currentBlock}`);

    let transactionsFound = 0;

    // ===================================================================================
    // CASE 1: Existing history - detect and fill gaps
    // ===================================================================================
    const hasExistingData = history.transactions.length > 0 || (history.records && history.records.length > 0);
    const isV2Only = history.transactions.length === 0 && history.records && history.records.length > 0;

    if (hasExistingData) {
        if (isV2Only) {
            console.log(`\nLoaded V2 history with ${history.records!.length} existing record(s)`);
        } else {
            console.log(`\nLoaded ${history.transactions.length} existing transaction(s)`);
        }
        console.log(`Block range: ${history.metadata.firstBlock} - ${history.metadata.lastBlock}`);
        
        // Early return if stakingOnly mode (only wanted staking rewards)
        if (stakingOnly) {
            try {
                await runStakingPipeline(accountId, history, outputFile, options.maxEpochsToCheck, endBlock);
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                console.error(`Staking pipeline error (partial results saved): ${msg}`);
            }
            saveHistory(outputFile, history);
            return history;
        }

        // For V2-only files, skip transaction-based gap analysis (go directly to Phase 2)
        let gapAnalysis: ReturnType<typeof detectGaps> | null = null;

        if (!isV2Only) {
            // Sort transactions before analysis
            history.transactions.sort((a, b) => a.block - b.block);

            // Detect gaps using the gap-detection module
            gapAnalysis = detectGaps(history.transactions);

            console.log(`\n=== Gap Analysis ===`);
            console.log(`  Internal gaps: ${gapAnalysis.internalGaps.length}`);
            console.log(`  Gap to creation: ${gapAnalysis.gapToCreation ? 'yes' : 'no'}`);
            console.log(`  Gap to present: ${gapAnalysis.gapToPresent ? 'yes' : 'no'}`);
            console.log(`  History complete: ${gapAnalysis.isComplete}`);

            // -----------------------------------------------------------------------------
            // PHASE 1: Fill internal gaps (highest priority)
            // -----------------------------------------------------------------------------
            if (gapAnalysis.internalGaps.length > 0 && !getStopSignal() && transactionsFound < maxTransactions) {
                console.log(`\n=== Phase 1: Filling ${gapAnalysis.internalGaps.length} internal gap(s) ===`);

                for (const gap of gapAnalysis.internalGaps) {
                    if (getStopSignal() || transactionsFound >= maxTransactions) break;

                    const filled = await fillGap(
                        accountId,
                        history,
                        outputFile,
                        gap,
                        Math.min(50, maxTransactions - transactionsFound)
                    );
                    transactionsFound += filled;
                }
            }
        } else {
            console.log(`\n=== V2 Format - Skipping transaction-based gap analysis ===`);
            console.log(`  (V2 files can only check for new data after lastBlock)`);
        }

        // -----------------------------------------------------------------------------
        // PHASE 2: Look for new data (after lastBlock) - "gap to present"
        // -----------------------------------------------------------------------------
        if (!getStopSignal() && transactionsFound < maxTransactions) {
            const lastBlock = history.metadata.lastBlock || 0;
            if (lastBlock < currentBlock) {
                console.log(`\n=== Phase 2: Looking for new data (blocks ${lastBlock + 1} - ${currentBlock}) ===`);
                
                // Fetch from APIs with block range constraint
                const newBlocks = await fetchTransactionBlocksFromAPIs(accountId, {
                    afterBlock: lastBlock,
                    beforeBlock: currentBlock + 1,
                    direction: 'forward'
                });
                
                if (newBlocks.length > 0) {
                    console.log(`  Found ${newBlocks.length} potential blocks from APIs`);
                    const apiFound = await processDiscoveredBlocks(
                        accountId,
                        history,
                        outputFile,
                        newBlocks,
                        maxTransactions - transactionsFound
                    );
                    transactionsFound += apiFound;
                }
                
                // Binary search for remaining new data
                if (!getStopSignal() && transactionsFound < maxTransactions) {
                    // Re-analyze to see if there's still a gap
                    history.transactions.sort((a, b) => a.block - b.block);
                    const newLastBlock = history.metadata.lastBlock || 0;
                    
                    if (newLastBlock < currentBlock - 1) {
                        const found = await searchForTransactions(
                            accountId,
                            history,
                            outputFile,
                            newLastBlock + 1,
                            currentBlock,
                            'forward',
                            Math.min(50, maxTransactions - transactionsFound),
                            currentBlock  // pass current block height to cap forward search
                        );
                        transactionsFound += found;
                    }
                }
            }
        }

        // -----------------------------------------------------------------------------
        // PHASE 2b: Create weekly balance snapshots if lastBlock is still behind
        // -----------------------------------------------------------------------------
        if (!getStopSignal()) {
            const updatedLastBlock = history.metadata.lastBlock || 0;
            if (currentBlock - updatedLastBlock > WEEKLY_SNAPSHOT_INTERVAL) {
                console.log(`\n=== Phase 2b: Creating weekly balance snapshots ===`);
                await createWeeklySnapshots(accountId, history, outputFile, updatedLastBlock + 1, currentBlock);
            }
        }

        // -----------------------------------------------------------------------------
        // PHASE 3: Look for old data (before firstBlock) - "gap to creation"
        // Skip for V2-only files (no transaction-based gap analysis available)
        // -----------------------------------------------------------------------------
        if (!isV2Only && !getStopSignal() && transactionsFound < maxTransactions && direction === 'backward') {
            const firstBlock = history.metadata.firstBlock || currentBlock;

            // Check if the earliest transaction has non-zero balance before
            // (indicating there's history before it)
            const sortedTxs = [...history.transactions].sort((a, b) => a.block - b.block);
            const earliestTx = sortedTxs.find(tx => !isStakingOnlyEntry(tx));

            // Use gapToCreation or user-specified range
            const hasGapToCreation = gapAnalysis?.gapToCreation !== null;
            const searchEndBlock = startBlock || firstBlock - 1;
            const searchStartBlock = endBlock || Math.max(0, searchEndBlock - 1000000);
            
            if (hasGapToCreation || (searchEndBlock > 0 && searchEndBlock > searchStartBlock)) {
                console.log(`\n=== Phase 3: Looking for old data (blocks ${searchStartBlock} - ${searchEndBlock}) ===`);
                
                // Fetch from APIs with block range constraint
                const oldBlocks = await fetchTransactionBlocksFromAPIs(accountId, {
                    afterBlock: searchStartBlock > 0 ? searchStartBlock - 1 : undefined,
                    beforeBlock: searchEndBlock + 1,
                    direction: 'backward'
                });
                
                if (oldBlocks.length > 0) {
                    console.log(`  Found ${oldBlocks.length} potential blocks from APIs`);
                    const apiFound = await processDiscoveredBlocks(
                        accountId,
                        history,
                        outputFile,
                        oldBlocks,
                        maxTransactions - transactionsFound
                    );
                    transactionsFound += apiFound;
                }
                
                // Binary search for remaining old data
                if (!getStopSignal() && transactionsFound < maxTransactions) {
                    // Re-check first block after API processing
                    history.transactions.sort((a, b) => a.block - b.block);
                    const newFirstBlock = history.metadata.firstBlock || currentBlock;
                    
                    if (newFirstBlock > searchStartBlock) {
                        const found = await searchForTransactions(
                            accountId,
                            history,
                            outputFile,
                            searchStartBlock,
                            newFirstBlock - 1,
                            'backward',
                            Math.min(50, maxTransactions - transactionsFound)
                        );
                        transactionsFound += found;
                    }
                }
            }
        }
    }
    // ===================================================================================
    // CASE 2: No existing history - full discovery
    // ===================================================================================
    else {
        console.log(`\nNo existing history found. Starting full discovery...`);
        
        if (stakingOnly) {
            // For staking-only mode, we need at least one transaction to anchor staking collection
            console.log(`Staking-only mode requires existing history. Fetching initial data...`);
        }
        
        // Determine search range
        const searchEndBlock = startBlock || currentBlock;
        const searchStartBlock = endBlock || Math.max(0, searchEndBlock - 1000000);
        
        console.log(`Search range: ${searchStartBlock} - ${searchEndBlock}`);
        
        // Fetch from all APIs (no range constraint for initial discovery)
        console.log(`\n=== Fetching transaction data from APIs ===`);
        const allBlocks = await fetchTransactionBlocksFromAPIs(accountId, {
            afterBlock: searchStartBlock > 0 ? searchStartBlock - 1 : undefined,
            beforeBlock: searchEndBlock + 1,
            maxBlocks: maxTransactions === Infinity ? undefined : maxTransactions * 2,
            direction
        });
        
        if (allBlocks.length > 0) {
            console.log(`\nTotal: ${allBlocks.length} blocks from APIs`);
            const apiFound = await processDiscoveredBlocks(
                accountId,
                history,
                outputFile,
                allBlocks,
                maxTransactions
            );
            transactionsFound += apiFound;
        }
        
        // Binary search for additional transactions
        if (!getStopSignal() && transactionsFound < maxTransactions) {
            // Determine remaining search range based on what we found
            let binarySearchStart: number, binarySearchEnd: number;
            
            if (history.transactions.length > 0) {
                if (direction === 'backward') {
                    binarySearchEnd = history.metadata.firstBlock! - 1;
                    binarySearchStart = searchStartBlock;
                } else {
                    binarySearchStart = history.metadata.lastBlock! + 1;
                    binarySearchEnd = searchEndBlock;
                }
            } else {
                binarySearchStart = searchStartBlock;
                binarySearchEnd = searchEndBlock;
            }
            
            if (binarySearchStart <= binarySearchEnd) {
                console.log(`\n=== Binary search: blocks ${binarySearchStart} - ${binarySearchEnd} ===`);
                const found = await searchForTransactions(
                    accountId,
                    history,
                    outputFile,
                    binarySearchStart,
                    binarySearchEnd,
                    direction,
                    maxTransactions - transactionsFound,
                    currentBlock  // pass current block height to cap forward search
                );
                transactionsFound += found;
            }
        }
    }

    // ===================================================================================
    // PHASE 4: Enrichment (transfer details, transaction blocks)
    // ===================================================================================
    if (!stakingOnly && !getStopSignal() && history.transactions.length > 0) {
        // Enrich with transaction blocks if missing
        const missingTxBlocks = history.transactions.filter(tx => 
            (tx.transactionBlock === null || tx.transactionBlock === undefined) && 
            tx.transactionHashes && tx.transactionHashes.length > 0
        ).length;
        
        if (missingTxBlocks > 0) {
            console.log(`\nFound ${missingTxBlocks} transaction(s) without transaction block info`);
            const enriched = await enrichTransactionsWithTransactionBlock(history, outputFile, 10);
            if (enriched > 0) {
                console.log(`Enriched ${enriched} transaction blocks`);
            }
        }
        
        // Enrich with transfer details if missing
        const enriched = await enrichTransactionsWithTransfers(history, outputFile, 50);
        if (enriched > 0) {
            console.log(`\nEnriched ${enriched} transaction(s) with transfer details`);
        }

        // Re-enrich staking pool balances for entries that have staking pool transfers
        // but are missing those pools in balance snapshots
        const stakingEnriched = await reEnrichStakingPoolBalances(accountId, outputFile, 50);
        if (stakingEnriched > 0) {
            // Reload history after re-enrichment
            const updatedHistory = loadExistingHistory(outputFile);
            if (updatedHistory) {
                history.transactions = updatedHistory.transactions;
            }
        }
    }

    // ===================================================================================
    // PHASE 5: Staking rewards collection
    // ===================================================================================
    const hasData = history.transactions.length > 0 || (history.records && history.records.length > 0);
    if (!getStopSignal() && hasData) {
        try {
            await runStakingPipeline(accountId, history, outputFile, options.maxEpochsToCheck, endBlock);
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`Staking pipeline error (partial results saved): ${msg}`);
        }
    }

    // Final sort and save
    if (history.transactions.length > 0) {
        history.transactions.sort((a, b) => a.block - b.block);
    }
    saveHistory(outputFile, history);
    
    console.log(`\n=== Export complete ===`);
    console.log(`Total transactions: ${history.metadata.totalTransactions}`);
    console.log(`Block range: ${history.metadata.firstBlock} - ${history.metadata.lastBlock}`);
    console.log(`Output saved to: ${outputFile}`);

    return history;
}

/**
 * Calculate weekly boundary block numbers aligned to fixed multiples of WEEKLY_SNAPSHOT_INTERVAL.
 */
function getWeeklyBoundaryBlocks(startBlock: number, endBlock: number): number[] {
    const boundaries: number[] = [];
    const firstBoundary = Math.ceil(startBlock / WEEKLY_SNAPSHOT_INTERVAL) * WEEKLY_SNAPSHOT_INTERVAL;
    for (let block = firstBoundary; block <= endBlock; block += WEEKLY_SNAPSHOT_INTERVAL) {
        boundaries.push(block);
    }
    return boundaries;
}

/**
 * Extract known non-staking token IDs from existing records.
 * Returns NEAR tracking flag, FT contract addresses, and intents token IDs.
 * Staking pools are excluded since they already have epoch boundary records.
 */
function getKnownNonStakingTokens(records: BalanceChangeRecord[], additionalFtContracts?: string[]): {
    nearTracked: boolean;
    ftContracts: string[];
    intentsTokens: string[];
} {
    const tokenIds = new Set(records.map(r => r.token_id));
    const nearTracked = tokenIds.has('near');

    const ftContracts: string[] = [];
    const intentsTokens: string[] = [];

    for (const tokenId of tokenIds) {
        if (tokenId === 'near') continue;
        if (isStakingPool(tokenId)) continue;
        if (tokenId.startsWith('nep141:')) {
            intentsTokens.push(tokenId);
        } else {
            ftContracts.push(tokenId);
        }
    }

    // Include FT contracts discovered via WASM inspection (e.g. dual-interface like meta-pool.near)
    if (additionalFtContracts) {
        for (const ft of additionalFtContracts) {
            if (!ftContracts.includes(ft)) {
                ftContracts.push(ft);
            }
        }
    }

    return { nearTracked, ftContracts, intentsTokens };
}

/**
 * Create weekly balance snapshot records for periods with no activity.
 * Snapshots confirm balances haven't changed and advance metadata.lastBlock.
 * Only covers non-staking tokens (NEAR, FT, intents) — staking pools
 * already have epoch boundary records.
 */
async function createWeeklySnapshots(
    accountId: string,
    history: AccountHistory,
    outputFile: string,
    startBlock: number,
    endBlock: number
): Promise<number> {
    const boundaries = getWeeklyBoundaryBlocks(startBlock, endBlock);
    if (boundaries.length === 0) return 0;

    const allRecords = [
        ...(history.records || []),
        ...convertToRecords(history.transactions)
    ];
    const knownTokens = getKnownNonStakingTokens(allRecords, history.discoveredFtContracts);
    if (!knownTokens.nearTracked && knownTokens.ftContracts.length === 0 && knownTokens.intentsTokens.length === 0) {
        return 0;
    }

    // Filter out boundaries that already have snapshot records
    const existingSnapshotBlocks = new Set(
        allRecords
            .filter(r => r.tx_hash === null && r.amount === '0')
            .map(r => r.block_height)
    );
    const maxSnapshotsPerCycle = 10;
    const newBoundaries = boundaries
        .filter(b => !existingSnapshotBlocks.has(b))
        .slice(0, maxSnapshotsPerCycle);
    if (newBoundaries.length === 0) return 0;

    let snapshotsCreated = 0;
    if (!history.records) history.records = [];

    for (const boundaryBlock of newBoundaries) {
        if (getStopSignal()) break;

        try {
            const snapshot = await getAllBalances(
                accountId,
                boundaryBlock,
                knownTokens.ftContracts.length > 0 ? knownTokens.ftContracts : null,
                knownTokens.intentsTokens.length > 0 ? knownTokens.intentsTokens : null,
                knownTokens.nearTracked,
                null  // No staking pools
            );

            const blockTimestamp = await getBlockTimestamp(boundaryBlock);
            const timestampStr = blockTimestamp
                ? new Date(Math.floor(blockTimestamp / 1_000_000)).toISOString()
                : null;

            let recordsAtBoundary = 0;

            // NEAR snapshot
            if (knownTokens.nearTracked && BigInt(snapshot.near || '0') > 0n) {
                history.records.push({
                    block_height: boundaryBlock,
                    block_timestamp: timestampStr,
                    tx_hash: null,
                    tx_block: null,
                    signer_id: null,
                    receiver_id: null,
                    predecessor_id: null,
                    token_id: 'near',
                    receipt_id: null,
                    counterparty: null,
                    amount: '0',
                    balance_before: snapshot.near,
                    balance_after: snapshot.near
                });
                recordsAtBoundary++;
            }

            // FT snapshots
            for (const contract of knownTokens.ftContracts) {
                const balance = snapshot.fungibleTokens?.[contract] || '0';
                if (BigInt(balance) > 0n) {
                    history.records.push({
                        block_height: boundaryBlock,
                        block_timestamp: timestampStr,
                        tx_hash: null,
                        tx_block: null,
                        signer_id: null,
                        receiver_id: null,
                        predecessor_id: null,
                        token_id: contract,
                        receipt_id: null,
                        counterparty: null,
                        amount: '0',
                        balance_before: balance,
                        balance_after: balance
                    });
                    recordsAtBoundary++;
                }
            }

            // Intents token snapshots
            for (const tokenId of knownTokens.intentsTokens) {
                const balance = snapshot.intentsTokens?.[tokenId] || '0';
                if (BigInt(balance) > 0n) {
                    history.records.push({
                        block_height: boundaryBlock,
                        block_timestamp: timestampStr,
                        tx_hash: null,
                        tx_block: null,
                        signer_id: null,
                        receiver_id: null,
                        predecessor_id: null,
                        token_id: tokenId,
                        receipt_id: null,
                        counterparty: null,
                        amount: '0',
                        balance_before: balance,
                        balance_after: balance
                    });
                    recordsAtBoundary++;
                }
            }

            if (recordsAtBoundary > 0) {
                snapshotsCreated += recordsAtBoundary;
                console.log(`    Snapshot at block ${boundaryBlock}: ${recordsAtBoundary} token(s)`);
            }
        } catch (error: any) {
            if (error.message?.includes('rate limit') || error.message?.includes('cancelled')) {
                break;
            }
            console.warn(`    Warning: could not create snapshot at block ${boundaryBlock}: ${error.message}`);
        }
    }

    if (snapshotsCreated > 0) {
        // Update lastBlock to the highest snapshot boundary
        const highestBoundary = newBoundaries[Math.min(newBoundaries.length, maxSnapshotsPerCycle) - 1]!;
        if (highestBoundary > (history.metadata.lastBlock || 0)) {
            history.metadata.lastBlock = highestBoundary;
        }
        saveHistory(outputFile, history);
        console.log(`    Created ${snapshotsCreated} weekly snapshot record(s)`);
    }

    return snapshotsCreated;
}

/**
 * Binary search for transactions in a block range.
 * Returns the number of transactions found and added.
 */
async function searchForTransactions(
    accountId: string,
    history: AccountHistory,
    outputFile: string,
    searchStart: number,
    searchEnd: number,
    direction: 'forward' | 'backward',
    maxTransactions: number,
    currentBlockHeight?: number
): Promise<number> {
    let transactionsFound = 0;
    let currentStart = searchStart;
    let currentEnd = searchEnd;
    const initialRangeSize = searchEnd - searchStart;
    let currentRangeSize = initialRangeSize;
    const maxRangeSize = Math.max(initialRangeSize * 32, 32000000);
    
    // For forward search, use provided currentBlockHeight or get it once
    const blockHeightLimit = direction === 'forward' 
        ? (currentBlockHeight || await getCurrentBlockHeight())
        : undefined;
    
    while (transactionsFound < maxTransactions && !getStopSignal()) {
        // Validate range
        if (direction === 'backward' && currentEnd < 0) break;
        if (direction === 'forward' && currentStart > currentEnd) break;
        // For forward search, stop if we've reached the current block
        if (direction === 'forward' && blockHeightLimit && currentStart >= blockHeightLimit) break;
        
        console.log(`  Searching blocks ${currentStart} - ${currentEnd}...`);
        
        // Clear cache periodically
        if (transactionsFound % 10 === 0) {
            clearBalanceCache();
        }
        
        // Check account existence when searching backward
        if (direction === 'backward') {
            try {
                const exists = await accountExistsAtBlock(accountId, currentStart);
                if (!exists) {
                    console.log(`  Account doesn't exist at block ${currentStart} - reached beginning`);
                    history.metadata.historyComplete = true;
                    saveHistory(outputFile, history);
                    break;
                }
            } catch (error: any) {
                if (error.message.includes('rate limit') || error.message.includes('cancelled')) {
                    saveHistory(outputFile, history);
                    break;
                }
            }
        }
        
        let balanceChange: BalanceChanges;
        try {
            balanceChange = await findLatestBalanceChangingBlock(accountId, currentStart, currentEnd);
        } catch (error: any) {
            if (error.message.includes('rate limit') || error.message.includes('cancelled')) {
                saveHistory(outputFile, history);
                break;
            }
            if (error.message.includes('does not exist')) {
                if (direction === 'backward') {
                    history.metadata.historyComplete = true;
                }
                saveHistory(outputFile, history);
                break;
            }
            throw error;
        }
        
        if (!balanceChange.hasChanges || !balanceChange.block) {
            // Create weekly snapshots for the scanned range (forward only)
            if (direction === 'forward') {
                await createWeeklySnapshots(accountId, history, outputFile, currentStart, currentEnd);
            }

            // No changes found - expand range
            if (currentRangeSize < maxRangeSize) {
                currentRangeSize = Math.min(currentRangeSize * 2, maxRangeSize);
            }

            if (direction === 'backward') {
                currentEnd = currentStart - 1;
                currentStart = Math.max(0, currentEnd - currentRangeSize);
            } else {
                currentStart = currentEnd + 1;
                // Cap at current block height to avoid searching future blocks
                if (blockHeightLimit) {
                    currentEnd = Math.min(currentStart + currentRangeSize, blockHeightLimit);
                } else {
                    currentEnd = currentStart + currentRangeSize;
                }
                // If we've already searched up to the current block, stop
                if (currentStart >= currentEnd) {
                    console.log(`  Reached current block height (${blockHeightLimit}) - stopping forward search`);
                    break;
                }
            }

            saveHistory(outputFile, history);
            continue;
        }
        
        // Reset range size when we find something
        currentRangeSize = initialRangeSize;
        
        // Check for duplicate
        const existingEntry = history.transactions.find(t => t.block === balanceChange.block);
        if (existingEntry) {
            if (direction === 'backward') {
                currentEnd = balanceChange.block! - 1;
            } else {
                currentStart = balanceChange.block! + 1;
            }
            continue;
        }
        
        // Find transaction details
        const txInfo = await findBalanceChangingTransaction(accountId, balanceChange.block);
        
        // Extract FT and intents tokens from discovered transfers and enrich balance snapshots
        const discoveredTokens = extractTokensFromTransfers(txInfo.transfers);
        await enrichBalancesWithDiscoveredTokens(accountId, balanceChange.block, balanceChange, discoveredTokens);
        
        // Create and add entry
        const entry: TransactionEntry = {
            block: balanceChange.block,
            transactionBlock: txInfo.transactionBlock,
            timestamp: txInfo.blockTimestamp,
            transactionHashes: txInfo.transactionHashes,
            transactions: txInfo.transactions,
            transfers: txInfo.transfers,
            balanceBefore: balanceChange.startBalance,
            balanceAfter: balanceChange.endBalance,
            changes: {
                nearChanged: balanceChange.nearChanged,
                nearDiff: balanceChange.nearDiff,
                tokensChanged: balanceChange.tokensChanged,
                intentsChanged: balanceChange.intentsChanged
            }
        };

        // Enrich with staking pool balances if this is a staking deposit/withdrawal
        await enrichWithStakingPoolBalances(accountId, entry, history.stakingPools);

        history.transactions.push(entry);
        transactionsFound++;
        
        console.log(`    Found transaction at block ${balanceChange.block}`);
        
        // Update metadata
        const allBlocks = history.transactions.map(t => t.block);
        history.metadata.firstBlock = Math.min(...allBlocks);
        history.metadata.lastBlock = Math.max(...allBlocks);
        history.metadata.totalTransactions = history.transactions.length;
        
        // Update search range
        if (direction === 'backward') {
            currentEnd = balanceChange.block - 1;
        } else {
            currentStart = balanceChange.block + 1;
        }
        
        // Save periodically
        if (transactionsFound % 5 === 0) {
            history.updatedAt = new Date().toISOString();
            saveHistory(outputFile, history);
        }
    }
    
    return transactionsFound;
}

/**
 * Re-enrich FT balances for entries that have FT transfers but are missing those tokens in balance snapshots.
 * This fixes entries that were created before FT balance enrichment was implemented.
 *
 * @param accountId - The NEAR account ID
 * @param outputFile - Path to the history JSON file
 * @param maxToEnrich - Maximum number of entries to re-enrich (default: 50)
 * @returns Number of entries re-enriched
 */
export async function reEnrichFTBalances(
    accountId: string,
    outputFile: string,
    maxToEnrich: number = 50
): Promise<number> {
    const history = loadExistingHistory(outputFile);

    if (!history) {
        console.log(`No history file found for ${accountId}`);
        return 0;
    }

    // Find entries that have FT transfers but are missing those tokens in fungibleTokens
    const entriesToEnrich = history.transactions.filter(tx => {
        if (!tx.transfers || tx.transfers.length === 0) {
            return false;
        }

        // Get FT tokens from transfers
        const ftTokensInTransfers = new Set(
            tx.transfers
                .filter(t => t.type === 'ft' && t.tokenId)
                .map(t => t.tokenId!)
        );

        if (ftTokensInTransfers.size === 0) {
            return false;
        }

        // Check if any FT token is missing from balanceAfter.fungibleTokens
        const existingFtTokens = new Set(Object.keys(tx.balanceAfter?.fungibleTokens || {}));

        for (const token of ftTokensInTransfers) {
            if (!existingFtTokens.has(token)) {
                return true; // Found a missing token
            }
        }

        return false;
    });

    if (entriesToEnrich.length === 0) {
        console.log(`[${accountId}] No entries need FT balance re-enrichment`);
        return 0;
    }

    console.log(`[${accountId}] Found ${entriesToEnrich.length} entries needing FT balance re-enrichment`);

    let enriched = 0;
    for (const tx of entriesToEnrich) {
        if (enriched >= maxToEnrich) {
            console.log(`[${accountId}] Reached max re-enrichment limit (${maxToEnrich})`);
            break;
        }

        if (getStopSignal()) {
            break;
        }

        try {
            // Extract FT tokens from transfers
            const discoveredTokens = extractTokensFromTransfers(tx.transfers || []);

            if (discoveredTokens.ftTokens.size === 0 && discoveredTokens.intentsTokens.size === 0) {
                continue;
            }

            console.log(`[${accountId}] Re-enriching FT balances at block ${tx.block}...`);

            // Create a BalanceChanges object from the TransactionEntry
            const balanceChange: BalanceChanges = {
                hasChanges: true,
                nearChanged: tx.changes?.nearChanged || false,
                tokensChanged: tx.changes?.tokensChanged || {},
                intentsChanged: tx.changes?.intentsChanged || {},
                nearDiff: tx.changes?.nearDiff,
                startBalance: tx.balanceBefore,
                endBalance: tx.balanceAfter,
                block: tx.block
            };

            // Call the enrichment function
            await enrichBalancesWithDiscoveredTokens(accountId, tx.block, balanceChange, discoveredTokens);

            // Update the transaction entry with enriched balances
            tx.balanceBefore = balanceChange.startBalance;
            tx.balanceAfter = balanceChange.endBalance;
            tx.changes = {
                nearChanged: balanceChange.nearChanged,
                nearDiff: balanceChange.nearDiff,
                tokensChanged: balanceChange.tokensChanged,
                intentsChanged: balanceChange.intentsChanged,
                stakingChanged: tx.changes?.stakingChanged
            };

            enriched++;

            // Save progress periodically
            if (enriched % 5 === 0) {
                history.updatedAt = new Date().toISOString();
                saveHistory(outputFile, history);
            }
        } catch (error: any) {
            if (error.message.includes('rate limit') || error.message.includes('Operation cancelled')) {
                console.log(`[${accountId}] Error during FT re-enrichment: ${error.message}`);
                break;
            }
            console.log(`[${accountId}] Warning: Could not re-enrich FT balances at block ${tx.block}: ${error.message}`);
        }
    }

    if (enriched > 0) {
        history.updatedAt = new Date().toISOString();
        saveHistory(outputFile, history);
        console.log(`[${accountId}] Re-enriched FT balances for ${enriched} entries`);
    }

    return enriched;
}

/**
 * Re-enrich staking pool balances for entries that have staking pool transfers but are missing
 * those pools in balance snapshots. This fixes entries that were created before the staking
 * pool balance enrichment was implemented or fixed.
 *
 * @param accountId - The NEAR account ID
 * @param outputFile - Path to the history JSON file
 * @param maxToEnrich - Maximum number of entries to re-enrich (default: 50)
 * @returns Number of entries re-enriched
 */
export async function reEnrichStakingPoolBalances(
    accountId: string,
    outputFile: string,
    maxToEnrich: number = 50
): Promise<number> {
    const history = loadExistingHistory(outputFile);

    if (!history) {
        console.log(`No history file found for ${accountId}`);
        return 0;
    }

    // Find entries that have staking pool transfers but are missing those pools in stakingPools
    const entriesToEnrich = history.transactions.filter(tx => {
        if (!tx.transfers || tx.transfers.length === 0) {
            return false;
        }

        // Get staking pools from transfers (regex match OR known from WASM inspection)
        const knownSet = history.stakingPools ? new Set(history.stakingPools) : null;
        const stakingPoolsInTransfers = new Set(
            tx.transfers
                .filter(t => t.counterparty && (isStakingPool(t.counterparty) || knownSet?.has(t.counterparty)))
                .map(t => t.counterparty!)
        );

        if (stakingPoolsInTransfers.size === 0) {
            return false;
        }

        // Check if any staking pool is missing from balanceAfter.stakingPools
        const existingStakingPools = new Set(Object.keys(tx.balanceAfter?.stakingPools || {}));

        for (const pool of stakingPoolsInTransfers) {
            if (!existingStakingPools.has(pool)) {
                return true; // Found a missing pool
            }
        }

        return false;
    });

    if (entriesToEnrich.length === 0) {
        console.log(`[${accountId}] No entries need staking pool balance re-enrichment`);
        return 0;
    }

    console.log(`[${accountId}] Found ${entriesToEnrich.length} entries needing staking pool balance re-enrichment`);

    let enriched = 0;
    for (const tx of entriesToEnrich) {
        if (enriched >= maxToEnrich) {
            console.log(`[${accountId}] Reached max staking re-enrichment limit (${maxToEnrich})`);
            break;
        }

        if (getStopSignal()) {
            break;
        }

        try {
            console.log(`[${accountId}] Re-enriching staking pool balances at block ${tx.block}...`);

            // Call the enrichment function
            await enrichWithStakingPoolBalances(accountId, tx, history.stakingPools);

            enriched++;

            // Save progress periodically
            if (enriched % 5 === 0) {
                history.updatedAt = new Date().toISOString();
                saveHistory(outputFile, history);
            }
        } catch (error: any) {
            if (error.message.includes('rate limit') || error.message.includes('Operation cancelled')) {
                console.log(`[${accountId}] Error during staking re-enrichment: ${error.message}`);
                break;
            }
            console.log(`[${accountId}] Warning: Could not re-enrich staking pool balances at block ${tx.block}: ${error.message}`);
        }
    }

    if (enriched > 0) {
        history.updatedAt = new Date().toISOString();
        saveHistory(outputFile, history);
        console.log(`[${accountId}] Re-enriched staking pool balances for ${enriched} entries`);
    }

    return enriched;
}

/**
 * Verify an existing history file
 */
export function verifyHistoryFile(filePath: string): VerificationResults {
    const history = loadExistingHistory(filePath);
    
    if (!history) {
        return { valid: false, error: 'Could not load history file', totalTransactions: 0, verifiedCount: 0, errorCount: 0, errors: [] };
    }

    const results: VerificationResults = {
        valid: true,
        totalTransactions: history.transactions.length,
        verifiedCount: 0,
        errorCount: 0,
        errors: []
    };

    // Sort transactions by block and filter out staking-only entries
    // Staking-only entries don't track NEAR/FT/intents balances, so they shouldn't affect connectivity verification
    const sortedTransactions = [...history.transactions]
        .filter(tx => !isStakingOnlyEntry(tx))
        .sort((a, b) => a.block - b.block);

    for (let i = 1; i < sortedTransactions.length; i++) {
        const prevTx = sortedTransactions[i - 1];
        const currTx = sortedTransactions[i];

        if (prevTx && currTx) {
            const verification = verifyTransactionConnectivity(currTx, prevTx);
            results.verifiedCount++;

            if (!verification.valid) {
                results.valid = false;
                results.errorCount++;
                results.errors.push({
                    previousBlock: prevTx.block,
                    currentBlock: currTx.block,
                    errors: verification.errors
                });
            }
        }
    }

    return results;
}

/**
 * Fetch block timestamp from the blockchain
 * Tries neardata.xyz first, then falls back to standard RPC
 */
async function fetchBlockTimestamp(blockHeight: number): Promise<number | null> {
    try {
        // Try neardata.xyz first (faster and provides more data)
        const neardataBlock = await fetchNeardataBlock(blockHeight);
        if (neardataBlock?.block?.header?.timestamp) {
            return neardataBlock.block.header.timestamp;
        }

        // Fallback to standard RPC
        const blockData = await fetchBlockData(blockHeight);
        if (blockData?.header?.timestamp) {
            return blockData.header.timestamp;
        }
    } catch (error: any) {
        console.warn(`Could not fetch timestamp for block ${blockHeight}: ${error.message}`);
    }
    return null;
}

/**
 * Enrich existing history with missing timestamps
 * Fetches timestamps from the blockchain for transactions that don't have them
 */
async function enrichTimestamps(
    history: AccountHistory,
    outputFile: string
): Promise<number> {
    // Find transactions with missing timestamps
    const transactionsNeedingTimestamps = history.transactions.filter(t => t.timestamp === null);
    
    if (transactionsNeedingTimestamps.length === 0) {
        console.log('All transactions already have timestamps');
        return 0;
    }

    console.log(`Found ${transactionsNeedingTimestamps.length} transactions with missing timestamps`);
    
    let enrichedCount = 0;
    
    for (let i = 0; i < transactionsNeedingTimestamps.length; i++) {
        if (getStopSignal()) {
            console.log('Stop signal received, saving progress...');
            break;
        }

        const transaction = transactionsNeedingTimestamps[i];
        if (!transaction) continue;

        console.log(`Fetching timestamp for block ${transaction.block} (${i + 1}/${transactionsNeedingTimestamps.length})...`);
        
        const timestamp = await fetchBlockTimestamp(transaction.block);
        
        if (timestamp !== null) {
            transaction.timestamp = timestamp;
            enrichedCount++;
            
            // Save progress periodically
            if (enrichedCount % 10 === 0) {
                history.updatedAt = new Date().toISOString();
                saveHistory(outputFile, history);
                console.log(`Progress saved (${enrichedCount} timestamps fetched)`);
            }
        } else {
            console.warn(`Could not fetch timestamp for block ${transaction.block}`);
        }
    }

    // Final save
    if (enrichedCount > 0) {
        history.updatedAt = new Date().toISOString();
        saveHistory(outputFile, history);
    }

    return enrichedCount;
}

/**
 * Parse command line arguments
 */
function parseArgs(): ParsedArgs {
    const args = process.argv.slice(2);
    const options: ParsedArgs = {
        accountId: null,
        outputFile: null,
        direction: 'backward',
        maxTransactions: 100,
        startBlock: null,
        endBlock: null,
        verify: false,
        fillGapsOnly: false,
        enrich: false,
        stakingOnly: false,
        help: false
    };

    for (let i = 0; i < args.length; i++) {
        let arg = args[i];
        let value: string | undefined;
        
        // Handle --option=value style arguments
        if (arg && arg.includes('=')) {
            const [key, val] = arg.split('=', 2);
            arg = key;
            value = val;
        }
        
        switch (arg) {
            case '--account':
            case '-a':
                if (value !== undefined) {
                    options.accountId = value;
                } else if (args[i + 1]) {
                    options.accountId = args[++i] ?? null;
                }
                break;
            case '--output':
            case '-o':
                if (value !== undefined) {
                    options.outputFile = value;
                } else if (args[i + 1]) {
                    options.outputFile = args[++i] ?? null;
                }
                break;
            case '--direction':
            case '-d':
                if (value !== undefined) {
                    options.direction = value as 'forward' | 'backward';
                } else if (args[i + 1]) {
                    options.direction = args[++i] as 'forward' | 'backward';
                }
                break;
            case '--max':
            case '-m':
                if (value !== undefined) {
                    options.maxTransactions = parseInt(value, 10);
                } else if (args[i + 1]) {
                    options.maxTransactions = parseInt(args[++i]!, 10);
                }
                break;
            case '--start-block':
                if (value !== undefined) {
                    options.startBlock = parseInt(value, 10);
                } else if (args[i + 1]) {
                    options.startBlock = parseInt(args[++i]!, 10);
                }
                break;
            case '--end-block':
                if (value !== undefined) {
                    options.endBlock = parseInt(value, 10);
                } else if (args[i + 1]) {
                    options.endBlock = parseInt(args[++i]!, 10);
                }
                break;
            case '--verify':
            case '-v':
                options.verify = true;
                break;
            case '--fill-gaps':
            case '--fill-gaps-only':
                options.fillGapsOnly = true;
                break;
            case '--enrich':
                options.enrich = true;
                break;
            case '--staking':
                options.stakingOnly = true;
                break;
            case '--help':
            case '-h':
                options.help = true;
                break;
            default:
                // If not a flag, treat as account ID
                if (arg && !arg.startsWith('-') && !options.accountId) {
                    options.accountId = arg ?? null;
                }
        }
    }

    return options;
}

/**
 * Print help message
 */
function printHelp(): void {
    console.log(`
NEAR Accounting Export - Get account transaction history

Usage:
  node get-account-history.js [options] <account-id>

Options:
  -a, --account <id>      NEAR account ID to fetch history for
  -o, --output <file>     Output file path (default: <account-id>.json)
  -d, --direction <dir>   Search direction: 'forward' or 'backward' (default: backward)
  -m, --max <number>      Maximum transactions to fetch (default: 100)
  --start-block <number>  Starting block height
  --end-block <number>    Ending block height
  -v, --verify            Verify an existing history file
  --fill-gaps-only        Only fill gaps in existing history, don't search for new transactions
  --enrich                Enrich existing history with missing timestamps and transfer details
  --staking               Only collect staking reward entries (no enrichment or new transactions)
  -h, --help              Show this help message

Environment Variables:
  NEAR_RPC_ENDPOINT       RPC endpoint URL (default: https://archival-rpc.mainnet.fastnear.com)
  RPC_DELAY_MS            Delay between RPC calls in ms (default: 50)

Behavior:
  The script automatically detects and fills gaps in existing transaction history where
  balance connectivity is broken. After filling gaps, it continues searching for new
  balance changes in adjacent ranges. When no changes are found, it moves to the next
  adjacent range of equal size. It continues until interrupted (Ctrl+C), rate limited,
  max transactions reached, or endpoint becomes unresponsive. Progress is saved continuously.

Examples:
  # Fetch last 50 transactions for an account
  node get-account-history.js --account myaccount.near --max 50

  # Continue fetching backward from existing file (fills gaps automatically)
  node get-account-history.js --account myaccount.near --output ./history.json

  # Only fill gaps in existing history without searching for new transactions
  node get-account-history.js --fill-gaps-only --output ./history.json

  # Fetch forward from a specific block
  node get-account-history.js -a myaccount.near --direction forward --start-block 100000000

  # Verify an existing history file
  node get-account-history.js --verify --output ./history.json
`);
}

// Main execution
async function main(): Promise<void> {
    const options = parseArgs();

    if (options.help) {
        printHelp();
        process.exit(0);
    }

    if (options.verify && options.outputFile) {
        console.log(`Verifying history file: ${options.outputFile}`);
        const results = verifyHistoryFile(options.outputFile);
        console.log('\nVerification Results:');
        console.log(`  Total transactions: ${results.totalTransactions}`);
        console.log(`  Verified: ${results.verifiedCount}`);
        console.log(`  Errors: ${results.errorCount}`);
        
        if (!results.valid) {
            console.log('\nErrors found:');
            results.errors.forEach(err => {
                console.log(`  Block ${err.previousBlock} -> ${err.currentBlock}:`);
                err.errors.forEach(e => console.log(`    - ${e.message}`));
            });
            process.exit(1);
        } else {
            console.log('\nAll transactions verified successfully!');
            process.exit(0);
        }
    }

    if (options.fillGapsOnly && options.outputFile) {
        console.log(`Filling gaps in history file: ${options.outputFile}`);
        
        const history = loadExistingHistory(options.outputFile);
        if (!history) {
            console.error('Error: No existing history file found');
            process.exit(1);
        }
        
        // Handle graceful shutdown
        process.on('SIGINT', () => {
            console.log('\nReceived SIGINT, stopping gracefully...');
            setStopSignal(true);
        });

        process.on('SIGTERM', () => {
            console.log('\nReceived SIGTERM, stopping gracefully...');
            setStopSignal(true);
        });
        
        try {
            const filled = await fillGaps(history, options.outputFile, options.maxTransactions);
            console.log(`\n=== Gap filling complete ===`);
            console.log(`Total gaps filled: ${filled}`);
            process.exit(0);
        } catch (error: any) {
            console.error('Error:', error.message);
            process.exit(1);
        }
    }

    if (options.enrich && options.outputFile) {
        console.log(`Enriching history file with timestamps: ${options.outputFile}`);
        
        const history = loadExistingHistory(options.outputFile);
        if (!history) {
            console.error('Error: No existing history file found');
            process.exit(1);
        }
        
        // Handle graceful shutdown
        process.on('SIGINT', () => {
            console.log('\nReceived SIGINT, stopping gracefully...');
            setStopSignal(true);
        });

        process.on('SIGTERM', () => {
            console.log('\nReceived SIGTERM, stopping gracefully...');
            setStopSignal(true);
        });
        
        try {
            const timestampsAdded = await enrichTimestamps(history, options.outputFile);
            console.log(`Total timestamps added: ${timestampsAdded}`);
            
            // Enrich transaction blocks
            console.log(`\nEnriching transaction blocks...`);
            const transactionBlocksEnriched = await enrichTransactionsWithTransactionBlock(history, options.outputFile, options.maxTransactions);
            console.log(`Total transaction blocks enriched: ${transactionBlocksEnriched}`);
            
            // Also enrich transfer details
            console.log(`\nEnriching transfer details...`);
            const transfersEnriched = await enrichTransactionsWithTransfers(history, options.outputFile, options.maxTransactions);
            console.log(`Total transfers enriched: ${transfersEnriched}`);
            
            console.log(`\n=== Enrichment complete ===`);
            process.exit(0);
        } catch (error: any) {
            console.error('Error:', error.message);
            process.exit(1);
        }
    }

    if (!options.accountId) {
        console.error('Error: Account ID is required');
        printHelp();
        process.exit(1);
    }

    // Set default output file
    if (!options.outputFile) {
        options.outputFile = `${options.accountId}.json`;
    }

    // Handle graceful shutdown
    process.on('SIGINT', () => {
        console.log('\nReceived SIGINT, stopping gracefully...');
        setStopSignal(true);
    });

    process.on('SIGTERM', () => {
        console.log('\nReceived SIGTERM, stopping gracefully...');
        setStopSignal(true);
    });

    try {
        await getAccountHistory(options as GetAccountHistoryOptions);
    } catch (error: any) {
        console.error('Error:', error.message);
        process.exit(1);
    }
}

// Run if called directly
if (import.meta.url === `file://${process.argv[1]}`) {
    main();
}
