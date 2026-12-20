/**
 * Record and replay every outbound HTTP request the sync code makes.
 *
 * All network clients in this project (RPC via @near-js/jsonrpc-client,
 * neardata, FastNear transfers/tx APIs, Pikespeak, NearBlocks) go through the
 * global `fetch`, so swapping `globalThis.fetch` is enough to put the whole
 * sync on a recording — no client needs to know about it.
 *
 * - record: requests go to the real network; each answer (or network error)
 *   is appended to `requests.jsonl` in the recordings directory.
 * - replay: no network. Each request is answered from the recording. A request
 *   that was never recorded is an error (thrown, and listed in `misses`), never
 *   a silent empty answer.
 *
 * A request is identified by method + URL + body (JSON bodies with sorted keys,
 * JSON-RPC `id` dropped). Headers are not part of the key and are never
 * written to disk, so API keys stay out of recordings. When the same request
 * is made several times, the n-th replay returns the n-th recorded answer;
 * past the last one it keeps returning the last (counted in `reused`).
 */

import fs from 'fs';
import path from 'path';

export type RecordingMode = 'record' | 'replay';

export interface RecordedAnswer {
    key: string;
    status?: number;
    statusText?: string;
    contentType?: string | null;
    body?: string;
    /** Set when fetch itself threw (DNS, connection reset, …) */
    error?: string;
}

export interface RecordingStats {
    /** requests answered (from network in record mode, from file in replay) */
    requests: number;
    /** replay: requests that were never recorded */
    misses: string[];
    /** replay: requests answered with a repeat of their last recorded answer */
    reused: number;
}

export interface RecordingSession {
    mode: RecordingMode;
    stats: RecordingStats;
    /** Put the original fetch back */
    restore(): void;
}

export const REQUESTS_FILE = 'requests.jsonl';

/** Query parameters that may carry credentials; never part of a key. */
const SECRET_PARAMS = /^(api[_-]?key|apikey|key|token|access[_-]?token)$/i;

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

/** The identity of a request: method, URL without secrets, normalized body. */
export function requestKey(method: string, url: string, body: string | null | undefined): string {
    let cleanUrl = url;
    try {
        const u = new URL(url);
        for (const name of [...u.searchParams.keys()]) {
            if (SECRET_PARAMS.test(name)) u.searchParams.delete(name);
        }
        u.searchParams.sort();
        cleanUrl = u.toString();
    } catch {
        // not an absolute URL; use as is
    }
    let cleanBody = body ?? '';
    if (cleanBody) {
        try {
            const parsed = JSON.parse(cleanBody);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'jsonrpc' in parsed) {
                delete parsed.id;
            }
            cleanBody = JSON.stringify(sortKeys(parsed));
        } catch {
            // not JSON; use as is
        }
    }
    return `${method.toUpperCase()} ${cleanUrl}${cleanBody ? `\n${cleanBody}` : ''}`;
}

async function describeRequest(input: unknown, init?: RequestInit): Promise<{ method: string; url: string; body: string | null }> {
    if (typeof Request !== 'undefined' && input instanceof Request) {
        const body = init?.body != null ? String(init.body) : (input.body ? await input.clone().text() : null);
        return { method: init?.method || input.method || 'GET', url: input.url, body };
    }
    const url = input instanceof URL ? input.toString() : String(input);
    let body: string | null = null;
    if (init?.body != null) {
        if (typeof init.body === 'string') body = init.body;
        else if (init.body instanceof URLSearchParams) body = init.body.toString();
        else if (init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body)) body = Buffer.from(init.body as ArrayBuffer).toString('utf8');
        else throw new Error(`network-recording: unsupported request body type for ${url}`);
    }
    return { method: init?.method || 'GET', url, body };
}

function toResponse(answer: RecordedAnswer): Response {
    if (answer.error !== undefined) {
        throw new TypeError(answer.error);
    }
    const status = answer.status ?? 200;
    const nullBody = status === 204 || status === 205 || status === 304;
    const headers: Record<string, string> = {};
    if (answer.contentType) headers['content-type'] = answer.contentType;
    return new Response(nullBody ? null : (answer.body ?? ''), { status, statusText: answer.statusText ?? '', headers });
}

/** Load a recordings directory: key → answers in the order they were recorded. */
export function loadRecordings(dir: string): Map<string, RecordedAnswer[]> {
    const file = path.join(dir, REQUESTS_FILE);
    const map = new Map<string, RecordedAnswer[]>();
    if (!fs.existsSync(file)) return map;
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const answer = JSON.parse(line) as RecordedAnswer;
        const list = map.get(answer.key);
        if (list) list.push(answer);
        else map.set(answer.key, [answer]);
    }
    return map;
}

export interface InstallOptions {
    mode: RecordingMode;
    /** Directory holding requests.jsonl */
    dir: string;
    /** record mode: where requests really go (default: the fetch in place now) */
    upstream?: typeof fetch;
}

/**
 * Replace globalThis.fetch with a recording (record) or a player (replay).
 * In record mode an existing requests.jsonl is replaced.
 */
export function installRecording({ mode, dir, upstream }: InstallOptions): RecordingSession {
    const original = globalThis.fetch;
    const realFetch = upstream ?? original;
    const stats: RecordingStats = { requests: 0, misses: [], reused: 0 };
    const file = path.join(dir, REQUESTS_FILE);

    let replayFetch: typeof fetch;
    if (mode === 'record') {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, '');
        replayFetch = (async (input: any, init?: RequestInit) => {
            const req = await describeRequest(input, init);
            const key = requestKey(req.method, req.url, req.body);
            stats.requests++;
            let response: Response;
            try {
                response = await realFetch(input, init);
            } catch (error: any) {
                const answer: RecordedAnswer = { key, error: String(error?.message ?? error) };
                fs.appendFileSync(file, JSON.stringify(answer) + '\n');
                throw error;
            }
            const body = await response.text();
            const answer: RecordedAnswer = {
                key,
                status: response.status,
                statusText: response.statusText,
                contentType: response.headers.get('content-type'),
                body,
            };
            fs.appendFileSync(file, JSON.stringify(answer) + '\n');
            return toResponse(answer);
        }) as typeof fetch;
    } else {
        const recordings = loadRecordings(dir);
        const served = new Map<string, number>();
        replayFetch = (async (input: any, init?: RequestInit) => {
            const req = await describeRequest(input, init);
            const key = requestKey(req.method, req.url, req.body);
            stats.requests++;
            const answers = recordings.get(key);
            if (!answers || answers.length === 0) {
                stats.misses.push(key);
                throw new Error(`network-recording: request not in recording (replay mode): ${key.slice(0, 300)}`);
            }
            const n = served.get(key) ?? 0;
            served.set(key, n + 1);
            if (n >= answers.length) stats.reused++;
            return toResponse(answers[Math.min(n, answers.length - 1)]!);
        }) as typeof fetch;
    }

    globalThis.fetch = replayFetch;
    return {
        mode,
        stats,
        restore() {
            globalThis.fetch = original;
        },
    };
}

/**
 * Make `Date.now()` and `new Date()` (no arguments) return a fixed instant, so
 * time-based decisions in the sync (retry back-off windows, `updatedAt`)
 * come out the same in record and replay. Returns a function that undoes it.
 */
export function freezeClock(ms: number): () => void {
    const RealDate = globalThis.Date;
    class FrozenDate extends RealDate {
        constructor(...args: any[]) {
            if (args.length === 0) super(ms);
            else super(...(args as [any]));
        }
        static override now(): number {
            return ms;
        }
    }
    globalThis.Date = FrozenDate as DateConstructor;
    return () => {
        globalThis.Date = RealDate;
    };
}
