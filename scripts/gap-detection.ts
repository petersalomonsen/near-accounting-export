/**
 * Gap Detection Module
 *
 * Pure functions for detecting gaps in balance history (V2 format:
 * BalanceChangeRecord[] with flat per-token records). A gap is a place where
 * one record's balance_after does not match the next record's balance_before.
 *
 * This module is stateless and performs no I/O - it operates purely on in-memory data.
 */

import {
    type BalanceChangeRecord,
    detectTokenGaps,
    type TokenGap
} from './balance-tracker.js';

/**
 * Gap analysis result for V2 format.
 */
export interface GapAnalysisV2 {
    /** Total number of gaps detected across all tokens */
    totalGaps: number;
    /** Per-token gaps detected */
    tokenGaps: TokenGap[];
    /** Unique tokens with gaps */
    tokensWithGaps: string[];
    /** Whether the history is complete (no gaps) */
    isComplete: boolean;
}

/**
 * Detect gaps in V2 format (BalanceChangeRecord[]).
 *
 * For V2 format, we use the per-token gap detection from balance-tracker.ts.
 * This is much simpler because each record is already per-token.
 *
 * @param records - Array of BalanceChangeRecord objects
 * @returns GapAnalysisV2 with detected gaps
 */
export function detectGapsV2(records: BalanceChangeRecord[]): GapAnalysisV2 {
    const tokenGaps = detectTokenGaps(records);

    const tokensWithGaps = [...new Set(tokenGaps.map(g => g.token_id))];

    return {
        totalGaps: tokenGaps.length,
        tokenGaps,
        tokensWithGaps,
        isComplete: tokenGaps.length === 0
    };
}

// Re-export TokenGap type from balance-tracker for convenience
export type { TokenGap, BalanceChangeRecord };
