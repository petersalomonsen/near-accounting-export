/**
 * A made-up chain for the compare-sync tests: two accounts (acct.near, whose
 * history is complete, and incomplete.near, whose is not) with the same
 * movements of NEAR, a fungible token (token.example.near) and the same token
 * inside NEAR Intents. It answers the requests one sync cycle makes, as a `fetch`
 * function, so record mode can run without the real network. Every name,
 * hash and amount here is invented.
 */

export const ACCOUNT = 'acct.near';
export const INCOMPLETE_ACCOUNT = 'incomplete.near';
const ACCOUNTS = new Set([ACCOUNT, INCOMPLETE_ACCOUNT]);
export const FT = 'token.example.near';
export const INTENTS_TOKEN = `nep141:${FT}`;
export const HEAD = 100_000_500;
const GENESIS_MS = Date.parse('2026-01-01T00:00:00Z');
const BLOCK_ZERO = 100_000_000;

/** Block time: one block per second from GENESIS_MS. */
export function blockMs(height: number): number {
    return GENESIS_MS + (height - BLOCK_ZERO) * 1000;
}
const ns = (height: number) => (BigInt(blockMs(height)) * 1_000_000n).toString();
const NEAR = 10n ** 24n;
const hash = (n: number | string) => `Fake${String(n).padStart(40, '1')}`;

export interface FakeChainOptions {
    /** FT balance the chain reports at and after block 100000480 (default 700; the transfers end at 800) */
    ftTailBalance?: bigint;
}

/** NEAR balance of the account at a block. */
function nearAt(block: number): bigint {
    if (block < 100_000_100) return 0n;
    if (block < 100_000_450) return 10n * NEAR;
    return 9n * NEAR;
}

function ftAt(block: number, tail: bigint): bigint {
    if (block < 100_000_200) return 0n;
    if (block < 100_000_400) return 500n;
    if (block < 100_000_480) return 800n;
    return tail;
}

function intentsAt(block: number): bigint {
    return block < 100_000_250 ? 0n : 42n;
}

function transfer(account: string, p: {
    block: number; asset: string; type: string; amount: bigint; before: bigint; after: bigint;
    other: string; idx: number;
}) {
    return {
        account_id: account,
        action_index: 0,
        amount: p.amount.toString(),
        asset_id: p.asset,
        asset_type: p.type,
        block_height: String(p.block),
        block_timestamp: ns(p.block),
        end_of_block_balance: p.after.toString(),
        log_index: 0,
        method_name: p.type === 'Native' ? null : 'ft_transfer',
        other_account_id: p.other,
        predecessor_id: p.amount > 0n ? p.other : account,
        receipt_account_id: p.type === 'Native' ? (p.amount > 0n ? account : p.other) : (p.type === 'Mt' ? 'intents.near' : FT),
        receipt_id: hash(`R${account}${p.idx}`),
        signer_id: p.amount > 0n ? p.other : account,
        start_of_block_balance: p.before.toString(),
        transaction_id: hash(`T${account}${p.idx}`),
        transfer_index: 0,
    };
}

const received = (a: string) => [
    transfer(a, { block: 100_000_100, asset: 'native:near', type: 'Native', amount: 10n * NEAR, before: 0n, after: 10n * NEAR, other: 'sender.near', idx: 1 }),
    transfer(a, { block: 100_000_200, asset: `nep141:${FT}`, type: 'Ft', amount: 500n, before: 0n, after: 500n, other: 'sender.near', idx: 2 }),
    transfer(a, { block: 100_000_250, asset: `nep245:intents.near:${INTENTS_TOKEN}`, type: 'Mt', amount: 42n, before: 0n, after: 42n, other: 'sender.near', idx: 3 }),
    transfer(a, { block: 100_000_400, asset: `nep141:${FT}`, type: 'Ft', amount: 300n, before: 500n, after: 800n, other: 'sender.near', idx: 4 }),
].reverse();
const sent = (a: string) => [
    transfer(a, { block: 100_000_450, asset: 'native:near', type: 'Native', amount: -1n * NEAR, before: 10n * NEAR, after: 9n * NEAR, other: 'receiver.near', idx: 5 }),
];

/** The FastNear TX index: the transactions the account signed or received. */
const txIndex = (a: string) => [100_000_450, 100_000_100].map((block, i) => ({
    account_id: a, transaction_hash: hash(`T${a}${i === 0 ? 5 : 1}`), tx_block_height: block - 1, tx_block_timestamp: ns(block - 1),
    tx_index: 0, is_signer: i === 0, is_receiver: i !== 0, is_predecessor: i === 0, is_real_signer: i === 0, is_real_receiver: i !== 0,
    is_any_signer: i === 0, is_delegated_signer: false, is_event_log: false, is_explicit_refund_to: false, is_function_call: false,
    is_action_arg: false, is_success: true,
}));

function blockView(height: number) {
    return {
        author: 'validator.example.near',
        chunks: [],
        header: {
            approvals: [], blockMerkleRoot: hash('m'), challengesResult: [], challengesRoot: hash('c'),
            chunkHeadersRoot: hash('h'), chunkMask: [], chunkReceiptsRoot: hash('r'), chunkTxRoot: hash('t'),
            chunksIncluded: 0, epochId: hash('e'), gasPrice: '100000000', hash: hash(height), height,
            lastDsFinalBlock: hash(height - 2), lastFinalBlock: hash(height - 2), latestProtocolVersion: 80,
            nextBpHash: hash('b'), nextEpochId: hash('n'), outcomeRoot: hash('o'), prevHash: hash(height - 1),
            prevHeight: height - 1, prevStateRoot: hash('s'), randomValue: hash('v'), signature: 'ed25519:fake',
            timestamp: Number(ns(height)), timestampNanosec: ns(height), totalSupply: '1', validatorProposals: [],
        },
    };
}

function rpcResult(result: unknown) {
    return { jsonrpc: '2.0', id: 'dontcare', result };
}

function rpcError(name: string, message: string) {
    return { jsonrpc: '2.0', id: 'dontcare', error: { name, code: -32000, message, data: message, cause: { name, info: {} } } };
}

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function bytes(value: unknown): number[] {
    return [...Buffer.from(JSON.stringify(value))];
}

/** A fetch that answers like the services one sync cycle talks to, for the made-up account. */
export function fakeChainFetch(opts: FakeChainOptions = {}): typeof fetch & { log: string[] } {
    const tail = opts.ftTailBalance ?? 700n;
    const log: string[] = [];
    const f = (async (input: any, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        log.push(`${init?.method ?? 'GET'} ${url} ${body ? JSON.stringify(body) : ''}`);

        if (url.includes('/v0/transfers')) {
            if (!ACCOUNTS.has(body.account_id)) return json({ resume_token: null, transfers: [] });
            const list = body.direction === 'receiver' ? received(body.account_id) : sent(body.account_id);
            const filtered = list.filter(t => !body.asset_id || t.asset_id === body.asset_id);
            return json({ resume_token: null, transfers: filtered });
        }

        if (url.includes('/v0/account') && body) {
            const txs = ACCOUNTS.has(body.account_id) ? txIndex(body.account_id) : [];
            return json({ account_txs: txs, resume_token: null, txs_count: txs.length });
        }

        if (body && body.jsonrpc) {
            const p = body.params ?? {};
            const block: number = typeof p.block_id === 'number' ? p.block_id : HEAD;
            if (block > HEAD) return json(rpcError('UNKNOWN_BLOCK', 'DB Not Found Error: BLOCK HEIGHT'));
            if (body.method === 'block') return json(rpcResult(blockView(block)));
            if (body.method === 'query' && p.request_type === 'view_account') {
                if (!ACCOUNTS.has(p.account_id)) return json(rpcError('UNKNOWN_ACCOUNT', `account ${p.account_id} does not exist`));
                return json(rpcResult({
                    amount: nearAt(block).toString(), locked: '0', code_hash: '11111111111111111111111111111111',
                    storage_usage: 100, storage_paid_at: 0, block_height: block, block_hash: hash(block),
                }));
            }
            if (body.method === 'query' && p.request_type === 'call_function') {
                const args = JSON.parse(Buffer.from(p.args_base64 ?? '', 'base64').toString() || '{}');
                let value: unknown;
                if (p.account_id === FT && p.method_name === 'ft_balance_of') value = ACCOUNTS.has(args.account_id) ? ftAt(block, tail).toString() : '0';
                else if (p.account_id === FT && p.method_name === 'ft_metadata') value = { spec: 'ft-1.0.0', name: 'Example', symbol: 'EX', decimals: 0 };
                else if (p.account_id === 'intents.near' && p.method_name === 'mt_batch_balance_of') {
                    value = (args.token_ids as string[]).map(t => (t === INTENTS_TOKEN ? intentsAt(block) : 0n).toString());
                } else {
                    return json(rpcError('HANDLER_ERROR', `wasm execution failed: MethodNotFound ${p.account_id}.${p.method_name}`));
                }
                return json(rpcResult({ result: bytes(value), logs: [], block_height: block, block_hash: hash(block) }));
            }
            return json(rpcError('UNKNOWN', `fake chain: ${body.method} not supported`));
        }

        return json({ error: 'not found' }, 404);
    }) as typeof fetch & { log: string[] };
    f.log = log;
    return f;
}
