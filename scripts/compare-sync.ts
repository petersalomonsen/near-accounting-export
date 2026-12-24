#!/usr/bin/env node
/**
 * Did a change to the sync code change what it writes?
 *
 * `run` takes a directory of V2 account history files, copies them, and runs
 * ONE worker cycle per account on the copies (the same steps the background
 * worker runs: account-cycle.ts runAccountSyncCycle), with every network
 * request recorded (record mode) or answered from a recording (replay mode,
 * no network). It writes one normalized JSON per account: records sorted,
 * volatile fields (createdAt, updatedAt) removed.
 *
 * `diff` compares two such output directories per account and per token.
 *
 * Typical use:
 *   1. on main:    compare-sync run --mode record --history <files> --recordings <rec> --out <out-main>
 *   2. on main:    compare-sync run --mode replay --history <files> --recordings <rec> --out <out-main>
 *   3. on branch:  compare-sync run --mode replay --history <files> --recordings <rec> --out <out-branch>
 *   4.             compare-sync diff <out-main> <out-branch>
 *
 * Recordings and outputs of real accounts hold private data: keep them out of
 * the repository.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { installRecording, freezeClock, type RecordingMode, type RecordingStats } from './network-recording.js';

/** Environment variables whose presence switches code paths (values never stored). */
export const API_KEY_VARS = ['FASTNEAR_API_KEY', 'PIKESPEAK_API_KEY', 'NEARBLOCKS_API_KEY', 'INTENTS_EXPLORER_API_KEY'] as const;

/** Pauses between requests and retry back-offs: pure waiting, zeroed in replay. */
const DELAY_VARS = [
    'RPC_DELAY_MS', 'FASTNEAR_TRANSFERS_DELAY_MS', 'FASTNEAR_TRANSFERS_RETRY_BASE_MS', 'FASTNEAR_TRANSFERS_RETRY_CAP_MS',
    'FASTNEAR_TX_DELAY_MS', 'PIKESPEAK_DELAY_MS', 'INTENTS_EXPLORER_DELAY_MS',
] as const;

/** Top-level fields of a history file that change on every write. */
const VOLATILE_FIELDS = new Set(['createdAt', 'updatedAt']);

export const META_FILE = 'meta.json';
export const REPORT_FILE = '_report.json';

export interface RecordingMeta {
    version: 1;
    /** The instant the sync saw as "now" (frozen for the whole run) */
    clockMs: number;
    accounts: string[];
    batchSize: number;
    maxEpochsToCheck: number;
    /** Which API keys were set while recording (true/false only) */
    apiKeysSet: Record<string, boolean>;
}

export interface RunOptions {
    mode: RecordingMode;
    historyDir: string;
    recordingsDir: string;
    outDir: string;
    /** Only these accounts (default: every V2 file in historyDir) */
    accounts?: string[];
    /** record mode: where requests really go (default: global fetch). For tests. */
    upstream?: typeof fetch;
    /** record mode: the frozen "now" (default: the real current time) */
    clockMs?: number;
}

export interface RunReport {
    mode: RecordingMode;
    accounts: string[];
    requests: number;
    /** replay: requests that were not in the recording */
    misses: string[];
    /** replay: requests answered with a repeat of their last recorded answer */
    reused: number;
}

function sortKeys(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(value as Record<string, unknown>).sort()) {
            out[k] = sortKeys((value as Record<string, unknown>)[k]);
        }
        return out;
    }
    return value;
}

function canonical(value: unknown): string {
    return JSON.stringify(sortKeys(value));
}

function compareRecords(a: any, b: any): number {
    if (a.token_id !== b.token_id) return String(a.token_id) < String(b.token_id) ? -1 : 1;
    if (a.block_height !== b.block_height) return Number(a.block_height) - Number(b.block_height);
    const ca = canonical(a);
    const cb = canonical(b);
    return ca < cb ? -1 : ca > cb ? 1 : 0;
}

/** A history file as the comparison sees it: deterministic order, no timestamps of the write. */
export function normalizeHistory(data: any): any {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
        if (VOLATILE_FIELDS.has(k)) continue;
        if (k === 'records') continue;
        if ((k === 'stakingPools' || k === 'discoveredFtContracts') && Array.isArray(v)) {
            out[k] = [...v].sort();
            continue;
        }
        out[k] = sortKeys(v);
    }
    out.records = [...(data.records ?? [])].map(sortKeys).sort(compareRecords);
    return sortKeys(out);
}

function isV2File(data: any): boolean {
    return data && data.version === 2 && Array.isArray(data.records) && typeof data.accountId === 'string';
}

/** accountId → file path, for every V2 history file in `dir`. */
export function findHistoryFiles(dir: string): Map<string, string> {
    const found = new Map<string, string>();
    for (const name of fs.readdirSync(dir).sort()) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(dir, name);
        try {
            const data = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (isV2File(data)) found.set(data.accountId, file);
        } catch {
            // not a history file
        }
    }
    return found;
}

function setEnv(name: string, value: string | undefined): () => void {
    const before = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    return () => {
        if (before === undefined) delete process.env[name];
        else process.env[name] = before;
    };
}

/**
 * Run one sync cycle per account on copies of the history files, with the
 * network recorded or replayed, and write normalized outputs to outDir.
 */
export async function runSyncComparison(opts: RunOptions): Promise<RunReport> {
    const { mode, historyDir, recordingsDir, outDir } = opts;
    const files = findHistoryFiles(historyDir);
    const metaFile = path.join(recordingsDir, META_FILE);

    const undo: Array<() => void> = [];
    // Replay: the pauses between requests are pure waiting; skip them. Set
    // before the sync modules load, which read them once at load.
    if (mode === 'replay') {
        for (const v of DELAY_VARS) if (process.env[v] === undefined) undo.push(setEnv(v, '0'));
    }
    // Loading these also loads .env (dotenv), as in the worker.
    const { SYNC_CONFIG } = await import('./api-server.js');
    const { runAccountSyncCycle } = await import('./account-cycle.js');

    let meta: RecordingMeta;
    if (mode === 'record') {
        meta = {
            version: 1,
            clockMs: opts.clockMs ?? Date.now(),
            accounts: (opts.accounts ?? [...files.keys()]).slice().sort(),
            batchSize: SYNC_CONFIG.batchSize,
            maxEpochsToCheck: SYNC_CONFIG.maxEpochsPerCycle,
            apiKeysSet: Object.fromEntries(API_KEY_VARS.map(v => [v, !!process.env[v]])),
        };
        fs.mkdirSync(recordingsDir, { recursive: true });
        fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2) + '\n');
    } else {
        if (!fs.existsSync(metaFile)) throw new Error(`No ${META_FILE} in ${recordingsDir}: record first`);
        meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as RecordingMeta;
        if (opts.accounts) {
            const unknown = opts.accounts.filter(a => !meta.accounts.includes(a));
            if (unknown.length > 0) throw new Error(`Not in the recording: ${unknown.join(', ')}`);
        }
        // Same code paths as when recording: an API key that was set must be
        // set now (any value: headers are not replayed), one that wasn't, not.
        for (const v of API_KEY_VARS) undo.push(setEnv(v, meta.apiKeysSet[v] ? 'replay-placeholder' : undefined));
    }
    const accounts = mode === 'record' ? meta.accounts : (opts.accounts ?? meta.accounts).slice().sort();
    const missingFiles = accounts.filter(a => !files.has(a));
    if (missingFiles.length > 0) {
        for (const u of undo.reverse()) u();
        throw new Error(`No history file in ${historyDir} for: ${missingFiles.join(', ')}`);
    }

    // Work on copies: the sync writes the files it reads.
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-sync-'));
    for (const a of accounts) fs.copyFileSync(files.get(a)!, path.join(workDir, `${a}.json`));

    const session = installRecording({ mode, dir: recordingsDir, upstream: opts.upstream });
    const unfreeze = freezeClock(meta.clockMs);
    let stats: RecordingStats;
    try {
        for (const accountId of accounts) {
            const outputFile = path.join(workDir, `${accountId}.json`);
            const before = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
            await runAccountSyncCycle(accountId, outputFile, {
                historyComplete: before?.metadata?.historyComplete === true,
                batchSize: meta.batchSize,
                maxEpochsToCheck: meta.maxEpochsToCheck,
            });
        }
    } finally {
        unfreeze();
        session.restore();
        stats = session.stats;
        for (const u of undo.reverse()) u();
    }

    fs.mkdirSync(outDir, { recursive: true });
    for (const accountId of accounts) {
        const data = JSON.parse(fs.readFileSync(path.join(workDir, `${accountId}.json`), 'utf8'));
        fs.writeFileSync(path.join(outDir, `${accountId}.json`), JSON.stringify(normalizeHistory(data), null, 2) + '\n');
    }
    fs.rmSync(workDir, { recursive: true, force: true });

    const report: RunReport = { mode, accounts, requests: stats.requests, misses: stats.misses, reused: stats.reused };
    fs.writeFileSync(path.join(outDir, REPORT_FILE), JSON.stringify(report, null, 2) + '\n');
    return report;
}

// ---------------------------------------------------------------------------
// diff

export interface RecordChange {
    block_height: number;
    tx_hash: string | null;
    receipt_id: string | null;
    fields: Record<string, { a: unknown; b: unknown }>;
}

export interface TokenDiff {
    token_id: string;
    onlyInA: any[];
    onlyInB: any[];
    changed: RecordChange[];
}

export interface AccountDiff {
    accountId: string;
    /** 'a' / 'b': the account's output exists only on that side */
    missingIn?: 'a' | 'b';
    /** Differences outside the records (metadata, stakingPools, …), by dotted path */
    fields: Record<string, { a: unknown; b: unknown }>;
    tokens: TokenDiff[];
}

export interface DiffResult {
    accounts: AccountDiff[];
    identical: boolean;
}

function flatten(value: unknown, prefix: string, out: Record<string, string>): void {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
    } else {
        out[prefix] = JSON.stringify(value);
    }
}

function recordIdentity(r: any): string {
    return `${r.block_height}|${r.tx_hash ?? ''}|${r.receipt_id ?? ''}`;
}

/** Records of one token in A vs B: removed, added, and pairs that differ in some fields. */
export function diffTokenRecords(tokenId: string, a: any[], b: any[]): TokenDiff {
    const countB = new Map<string, number>();
    for (const r of b) countB.set(canonical(r), (countB.get(canonical(r)) ?? 0) + 1);
    const onlyA: any[] = [];
    for (const r of a) {
        const c = canonical(r);
        const n = countB.get(c) ?? 0;
        if (n > 0) countB.set(c, n - 1);
        else onlyA.push(r);
    }
    const countA = new Map<string, number>();
    for (const r of a) countA.set(canonical(r), (countA.get(canonical(r)) ?? 0) + 1);
    const onlyB: any[] = [];
    for (const r of b) {
        const c = canonical(r);
        const n = countA.get(c) ?? 0;
        if (n > 0) countA.set(c, n - 1);
        else onlyB.push(r);
    }

    // Pair a removed and an added record at the same block/tx/receipt: a change.
    const changed: RecordChange[] = [];
    const restB = [...onlyB];
    const restA: any[] = [];
    for (const ra of onlyA) {
        const i = restB.findIndex(rb => recordIdentity(rb) === recordIdentity(ra));
        if (i < 0) {
            restA.push(ra);
            continue;
        }
        const rb = restB.splice(i, 1)[0];
        const fields: Record<string, { a: unknown; b: unknown }> = {};
        for (const k of new Set([...Object.keys(ra), ...Object.keys(rb)])) {
            if (canonical(ra[k]) !== canonical(rb[k])) fields[k] = { a: ra[k], b: rb[k] };
        }
        changed.push({ block_height: ra.block_height, tx_hash: ra.tx_hash ?? null, receipt_id: ra.receipt_id ?? null, fields });
    }
    return { token_id: tokenId, onlyInA: restA, onlyInB: restB, changed };
}

/** Compare two normalized histories of one account. */
export function diffHistories(accountId: string, a: any, b: any): AccountDiff {
    const fa: Record<string, string> = {};
    const fb: Record<string, string> = {};
    const { records: ra = [], ...restA } = a ?? {};
    const { records: rb = [], ...restB } = b ?? {};
    flatten(restA, '', fa);
    flatten(restB, '', fb);
    const fields: Record<string, { a: unknown; b: unknown }> = {};
    for (const k of [...new Set([...Object.keys(fa), ...Object.keys(fb)])].sort()) {
        if (fa[k] !== fb[k]) {
            fields[k] = { a: fa[k] === undefined ? undefined : JSON.parse(fa[k]!), b: fb[k] === undefined ? undefined : JSON.parse(fb[k]!) };
        }
    }
    const byToken = (records: any[]) => {
        const m = new Map<string, any[]>();
        for (const r of records) {
            const list = m.get(r.token_id);
            if (list) list.push(r);
            else m.set(r.token_id, [r]);
        }
        return m;
    };
    const ta = byToken(ra);
    const tb = byToken(rb);
    const tokens: TokenDiff[] = [];
    for (const t of [...new Set([...ta.keys(), ...tb.keys()])].sort()) {
        const d = diffTokenRecords(t, ta.get(t) ?? [], tb.get(t) ?? []);
        if (d.onlyInA.length || d.onlyInB.length || d.changed.length) tokens.push(d);
    }
    return { accountId, fields, tokens };
}

function outputFiles(dir: string): Map<string, string> {
    const m = new Map<string, string>();
    for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.json') || name.startsWith('_')) continue;
        m.set(name.slice(0, -'.json'.length), path.join(dir, name));
    }
    return m;
}

/** Compare every account output in two `run` output directories. */
export function diffOutputDirs(dirA: string, dirB: string): DiffResult {
    const a = outputFiles(dirA);
    const b = outputFiles(dirB);
    const accounts: AccountDiff[] = [];
    for (const id of [...new Set([...a.keys(), ...b.keys()])].sort()) {
        if (!a.has(id) || !b.has(id)) {
            accounts.push({ accountId: id, missingIn: a.has(id) ? 'b' : 'a', fields: {}, tokens: [] });
            continue;
        }
        const d = diffHistories(id, JSON.parse(fs.readFileSync(a.get(id)!, 'utf8')), JSON.parse(fs.readFileSync(b.get(id)!, 'utf8')));
        if (Object.keys(d.fields).length || d.tokens.length) accounts.push(d);
    }
    return { accounts, identical: accounts.length === 0 };
}

function short(r: any): string {
    return `block ${r.block_height} amount ${r.amount} ${r.balance_before} → ${r.balance_after}` +
        (r.tx_hash ? ` tx ${r.tx_hash}` : '') + (r.counterparty ? ` ⇄ ${r.counterparty}` : '');
}

/** Human-readable diff; `limit` caps the records shown per token and kind. */
export function formatDiff(result: DiffResult, limit = 20): string {
    if (result.identical) return 'No differences.';
    const lines: string[] = [];
    const capped = <T>(items: T[], show: (x: T) => string, indent: string) => {
        for (const x of items.slice(0, limit)) lines.push(indent + show(x));
        if (items.length > limit) lines.push(`${indent}… ${items.length - limit} more`);
    };
    for (const acc of result.accounts) {
        if (acc.missingIn) {
            lines.push(`${acc.accountId}: only in ${acc.missingIn === 'a' ? 'B' : 'A'}`);
            continue;
        }
        lines.push(`${acc.accountId}:`);
        for (const [k, v] of Object.entries(acc.fields)) {
            lines.push(`  ${k}: ${JSON.stringify(v.a)} → ${JSON.stringify(v.b)}`);
        }
        for (const t of acc.tokens) {
            lines.push(`  ${t.token_id}: ${t.onlyInA.length} only in A, ${t.onlyInB.length} only in B, ${t.changed.length} changed`);
            capped(t.onlyInA, r => `- ${short(r)}`, '    ');
            capped(t.onlyInB, r => `+ ${short(r)}`, '    ');
            capped(t.changed, c => `~ block ${c.block_height}${c.tx_hash ? ` tx ${c.tx_hash}` : ''}: ` +
                Object.entries(c.fields).map(([k, v]) => `${k} ${JSON.stringify(v.a)} → ${JSON.stringify(v.b)}`).join(', '), '    ');
        }
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI

const USAGE = `Usage:
  compare-sync run --mode record|replay --history <dir> --recordings <dir> --out <dir> [--accounts a,b]
  compare-sync diff <outDirA> <outDirB> [--limit N]

run     One worker sync cycle per account, on copies of the V2 history files in
        --history. record: real network, written to --recordings. replay: no
        network, answers from --recordings; a request that was not recorded is
        an error (exit code 2). Writes one normalized JSON per account to --out.
diff    Per account and token, the differences between two --out directories
        (exit code 1 when they differ).`;

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string> } {
    const positional: string[] = [];
    const flags: Record<string, string> = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]!;
        if (a.startsWith('--')) {
            const v = argv[i + 1];
            if (v === undefined || v.startsWith('--')) throw new Error(`Missing value for ${a}`);
            flags[a.slice(2)] = v;
            i++;
        } else {
            positional.push(a);
        }
    }
    return { positional, flags };
}

async function main(argv: string[]): Promise<number> {
    const { positional, flags } = parseArgs(argv);
    const cmd = positional[0];
    if (cmd === 'run') {
        const mode = flags.mode;
        if (mode !== 'record' && mode !== 'replay') throw new Error('--mode must be record or replay');
        for (const f of ['history', 'recordings', 'out']) if (!flags[f]) throw new Error(`--${f} is required`);
        const report = await runSyncComparison({
            mode,
            historyDir: flags.history!,
            recordingsDir: flags.recordings!,
            outDir: flags.out!,
            accounts: flags.accounts ? flags.accounts.split(',').map(s => s.trim()).filter(Boolean) : undefined,
        });
        console.log(`\n${mode}: ${report.accounts.length} account(s), ${report.requests} request(s), ${report.misses.length} not in recording, ${report.reused} answered with a repeat`);
        if (report.misses.length > 0) {
            console.error('Requests not in the recording (the output is NOT comparable):');
            for (const m of report.misses.slice(0, 50)) console.error(`  ${m.split('\n').join(' ')}`.slice(0, 400));
            return 2;
        }
        return 0;
    }
    if (cmd === 'diff') {
        const [, a, b] = positional;
        if (!a || !b) throw new Error('diff needs two directories');
        const result = diffOutputDirs(a, b);
        console.log(formatDiff(result, flags.limit ? parseInt(flags.limit, 10) : 20));
        return result.identical ? 0 : 1;
    }
    console.log(USAGE);
    return cmd ? 64 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
    main(process.argv.slice(2)).then(
        code => process.exit(code),
        err => {
            console.error(err instanceof Error ? err.message : err);
            console.error(USAGE);
            process.exit(64);
        }
    );
}
