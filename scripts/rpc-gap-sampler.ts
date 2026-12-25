// One owned token's on-chain balance at a block, read over RPC. Used by the
// transfers sync (transfers-sync.ts) where the transfers API cannot answer:
// non-transfer balance moves such as wNEAR/bridge mint & burn and unwraps.

import { getAllBalances } from './balance-tracker.js';

/** Reads the on-chain balance of one owned token (FT / intents / NEAR) at a block. */
export type BalanceAt = (token: string, block: number) => Promise<string>;

/** Default BalanceAt backed by getAllBalances (one RPC view per call). */
export function rpcBalanceAt(accountId: string): BalanceAt {
    return async (token, block) => {
        if (token === 'near') {
            return (await getAllBalances(accountId, block, null, null, true, null)).near;
        }
        if (token.startsWith('nep141:') || token.startsWith('nep245:')) {
            const snap = await getAllBalances(accountId, block, null, [token], false, null);
            return snap.intentsTokens[token] ?? '0';
        }
        // bare FT contract
        const snap = await getAllBalances(accountId, block, [token], null, false, null);
        return snap.fungibleTokens[token] ?? '0';
    };
}
