import {
    P,
    keys,
    counts,
    PLAYERS
} from './engine.mjs';

// REQUEST AND RESPONSE MANAGEMENT

const pending = new WeakMap();
const models = new Map();
const rawResponses = new WeakMap();

const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

const GROQ_PREFERRED_MODELS = {
    STRATEGY: [
        'llama-3.3-70b-versatile',
        'openai/gpt-oss-120b',
        'openai/gpt-oss-20b',
        'llama-3.1-8b-instant'
    ],
    EVALUATION: [
        'openai/gpt-oss-120b',
        'llama-3.3-70b-versatile',
        'openai/gpt-oss-20b',
        'llama-3.1-8b-instant'
    ]
};

const rawResponse = d =>
    d &&
    typeof d === 'object' &&
    rawResponses.has(d)
        ? rawResponses.get(d)
        : JSON.stringify(d, null, 2);

const env = (kind, suffix) => {
    const val =
        process.env[`GEMINI_${kind}_${suffix}`] ??
        process.env[`GROQ_${kind}_${suffix}`] ??
        (suffix === 'API_KEY' ? process.env.GROQ_API_KEY : undefined);

    return typeof val === 'string' ? val.trim() : val;
};

const isGroqProvider = (kind, key) =>
    key.startsWith('gsk_') ||
    /^groq$/i.test(
        env(kind, 'PROVIDER') ||
        process.env.AI_PROVIDER ||
        ''
    );

const extractErrorDetail = async res => {
    try {
        const body = await res.text();
        if (!body) return '';

        try {
            const parsed = JSON.parse(body);
            const msg = parsed?.error?.message || parsed?.message;
            return msg ? `: ${msg}` : '';
        } catch {
            return `: ${body.slice(0, 140)}`;
        }
    } catch {
        return '';
    }
};

const parseModelJson = (text, provider) => {
    const cleaned = text
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

    try {
        const parsed = JSON.parse(cleaned);

        if (
            parsed &&
            typeof parsed === 'object'
        ) {
            rawResponses.set(parsed, text);
        }

        return parsed;

    } catch {
        const e = Error(
            `${provider} returned invalid JSON`
        );

        e.responseText = text;

        throw e;
    }
};

// GROQ API REQUEST

async function callGroq(kind, prompt, key) {
    const headers = {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json'
    };

    const cacheKey = `groq:${kind}`;

    const configuredModel =
        process.env[`GROQ_${kind}_MODEL`]?.trim() ||
        env(kind, 'MODEL');

    // Ignore leftover Gemini model names if a Groq key is configured.
    let model =
        configuredModel &&
        !/^(models\/)?gemini/i.test(configuredModel)
            ? configuredModel
            : models.get(cacheKey);

    // Automatically discover compatible Groq chat models.

    if (!model) {
        const res = await fetch(
            `${GROQ_BASE_URL}/models`,
            {
                headers,
                signal: AbortSignal.timeout(10000)
            }
        );

        if (!res.ok) {
            const detail = await extractErrorDetail(res);
            throw Error(
                `Groq model discovery failed: ${res.status}${detail}`
            );
        }

        const d = await res.json();

        const candidates = (d.data || []).filter(x =>
            x?.id &&
            x.active !== false &&
            !/whisper|tts|orpheus|guard|safeguard|embed|compound|audio|speech|playai|distil/i
                .test(x.id)
        );

        const availableIds = new Set(
            candidates.map(x => x.id)
        );

        const preferred =
            GROQ_PREFERRED_MODELS[kind] ||
            GROQ_PREFERRED_MODELS.STRATEGY;

        model =
            preferred.find(id => availableIds.has(id)) ||
            candidates.find(x =>
                /llama|gpt-oss|qwen/i.test(x.id)
            )?.id ||
            candidates[0]?.id;

        if (!model) {
            throw Error('No compatible Groq model');
        }

        models.set(cacheKey, model);
    }

    const res = await fetch(
        `${GROQ_BASE_URL}/chat/completions`,
        {
            method: 'POST',

            headers,

            signal: AbortSignal.timeout(
                Number(
                    process.env.AI_REQUEST_TIMEOUT_MS
                ) || 45000
            ),

            body: JSON.stringify({
                model,

                temperature: 0.2,

                max_completion_tokens:
                    kind === 'STRATEGY'
                        ? 16384
                        : 8192,

                response_format: {
                    type: 'json_object'
                },

                messages: [
                    {
                        role: 'system',
                        content:
                            'Return ONLY a single valid JSON object matching the requested schema. Do not include markdown fences or extra text.'
                    },
                    {
                        role: 'user',
                        content: prompt
                    }
                ]
            })
        }
    );

    if (!res.ok) {
        const detail = await extractErrorDetail(res);

        if (
            res.status === 404 ||
            (res.status === 400 && /model/i.test(detail))
        ) {
            models.delete(cacheKey);
        }

        throw Error(
            `Groq HTTP ${res.status}${detail}`
        );
    }

    const d = await res.json();

    const text = d.choices?.[0]?.message?.content;

    if (!text) {
        throw Error('Empty Groq response');
    }

    return parseModelJson(text, 'Groq');
}

// GEMINI API REQUEST

async function callGemini(kind, prompt, key) {
    const headers = {
        'x-goog-api-key': key,
        'Content-Type': 'application/json'
    };

    const cacheKey = `gemini:${kind}`;

    let model =
        env(kind, 'MODEL') ||
        models.get(cacheKey);

    // Automatically discover compatible models.

    if (!model) {
        let url =
            `${GEMINI_BASE_URL}/models?pageSize=100`;

        let all = [];

        for (
            let page = 0;
            url && page < 20;
            page++
        ) {
            const res = await fetch(url, {
                headers,
                signal: AbortSignal.timeout(10000)
            });

            if (!res.ok) {
                throw Error(
                    'Model discovery failed: ' +
                    res.status
                );
            }

            const d = await res.json();

            all.push(...d.models || []);

            url = d.nextPageToken
                ? `${GEMINI_BASE_URL}/models?pageSize=100&pageToken=` +
                  encodeURIComponent(d.nextPageToken)
                : null;
        }

        const candidates = all.filter(x =>
            x.supportedGenerationMethods
                ?.includes('generateContent') &&
            !/image|tts|audio|embedding|robotics|live/i
                .test(x.name)
        );

        model = (
            candidates.find(x =>
                kind === 'EVALUATION'
                    ? /pro/i.test(x.name)
                    : /flash/i.test(x.name) &&
                      !/lite/i.test(x.name)
            ) ||
            candidates.find(x =>
                /flash/i.test(x.name)
            ) ||
            candidates[0]
        )?.name;

        if (!model) {
            throw Error('No compatible model');
        }

        models.set(cacheKey, model);
    }

    model = model.replace(/^models\//, '');

    const res = await fetch(
        `${GEMINI_BASE_URL}/models/${encodeURIComponent(model)}:generateContent`,
        {
            method: 'POST',

            headers,

            signal: AbortSignal.timeout(
                Number(
                    process.env.AI_REQUEST_TIMEOUT_MS
                ) || 45000
            ),

            body: JSON.stringify({
                contents: [
                    {
                        parts: [
                            {
                                text: prompt
                            }
                        ]
                    }
                ],

                generationConfig: {
                    responseMimeType: 'application/json',

                    maxOutputTokens:
                        kind === 'STRATEGY'
                            ? 16384
                            : 8192
                }
            })
        }
    );

    if (!res.ok) {
        if ([404, 400].includes(res.status)) {
            models.delete(cacheKey);
        }

        throw Error(
            'Gemini HTTP ' + res.status
        );
    }

    const d = await res.json();

    const text = d.candidates?.[0]
        ?.content?.parts
        ?.filter(x => !x.thought)
        .map(x => x.text || '')
        .join('');

    if (!text) {
        throw Error('Empty Gemini response');
    }

    return parseModelJson(text, 'Gemini');
}

// UNIFIED AI REQUEST DISPATCHER

export async function call(kind, prompt) {
    const key = env(kind, 'API_KEY');

    if (!key) {
        throw Error('API key not configured');
    }

    if (isGroqProvider(kind, key)) {
        return callGroq(kind, prompt, key);
    }

    return callGemini(kind, prompt, key);
}

// COMPACT PLAYER DATA
// Previous auction prices are intentionally excluded.

const compact = p => [
    p.id,
    p.name,
    p.role,
    p.rating,
    +p.overseas,
    p.base,
    p.position,
    p.stats?.['2026'] ?? null
];

const bots = r =>
    keys.filter(k => !r.teams[k].owner);

// GENERATE CURRENT AUCTION SNAPSHOT

export function snapshot(
    r,
    first = r.current
        ? (r.activeStrategy?.end ?? r.lot) + 1
        : (r.lot || 0) + 1
) {
    const next = (r.lot || 0) + 1;

    const offset = first - next;

    const upcoming = r.queue
        .slice(
            r.cursor + offset,
            r.cursor + offset + 10
        )
        .map((id, i) => ({
            lot: first + i,
            player: compact(P[id])
        }));

    const teams = Object.fromEntries(
        keys.map(k => [
            k,
            {
                human: !!r.teams[k].owner,

                purse: r.teams[k].purse,

                squad: r.teams[k].squad.map(id => [
                    ...compact(P[id]),
                    r.sold[id]?.price ?? 0
                ]),

                counts: counts(
                    r.teams[k].squad
                )
            }
        ])
    );

    return {
        requestId:
            `${r.code}:${r.round}:${first}:${r.version}`,

        round: r.round,

        lot: r.lot || 0,

        version: r.version,

        teams,

        upcoming,

        current: r.current
            ? {
                lot: r.lot,
                player: compact(P[r.current]),
                bid: r.bid,
                highest: r.highest
            }
            : null,

        remaining: PLAYERS
            .filter(p => !r.sold[p.id])
            .map(p => [
                p.id,
                p.role,
                p.rating,
                +p.overseas,
                p.base
            ]),

        soldIds: Object.keys(r.sold)
    };
}

// AI STRATEGY PROMPT

export const strategyPrompt = s => `
You manage independent competitive IPL fantasy
auction bots.

All prices are fictional integer lakhs.
Starting purse per franchise: 12500.

IMPORTANT PRICING RULE:

Never use or infer previous real IPL auction
prices, retention fees, salaries, or historical
market values.

Use ONLY the supplied:

- Player rating
- Player role
- Nationality
- Cricket performance
- Current-game purchase prices
- Franchise requirements
- Remaining player alternatives
- Remaining purse

Optimize a balanced playing XI before buying
expensive backup players.

Preserve sufficient funds to satisfy:

- Total squad: 18 to 24 players
- Indian players: 12 to 18
- Overseas players: 6 to 8
- At least one wicketkeeper
- At least five bowling options
- At least two Indian bowling options
- Playing XI maximum four overseas players

Aim for a final squad of 20 to 22 players.

Avoid collusion between AI franchises.
Do not assign predetermined winners.

Every AI franchise should compete independently.

For each AI franchise, return a bidding decision
for EVERY upcoming lot.

Return a maximum bid of zero if the franchise
is not interested in the player.

Marquee expenditure target: maximum 5500 lakhs.
Individual purchase maximum: 2500 lakhs.

The backend may enforce lower dynamic caps.

Batch budget is the maximum combined additional
expenditure since this snapshot, including any
intervening purchases.

Player array format:

[
    id,
    name,
    role,
    rating,
    overseas,
    base,
    position,
    2026Stats
]

Squad arrays append the current-game paidPrice.

Counts array:

[
    Indian,
    overseas,
    wicketkeepers,
    bowlingOptions,
    IndianBowlingOptions
]

Return ONLY valid JSON in the following format:

{
    "requestId": "EXACT_REQUEST_ID",
    "teams": {
        "TEAM": {
            "budget": 4000,
            "bids": [
                [
                    lot,
                    playerId,
                    maxBid,
                    priority0to5,
                    idealBid,
                    interest0to100,
                    aggressive0or1
                ]
            ]
        }
    }
}

Every AI franchise must be included.

Every upcoming player must have exactly one
decision for every AI franchise.

Human franchises do not need bidding decisions.

Do not fabricate player statistics.

CURRENT AUCTION STATE:

${JSON.stringify(s)}
`;

// VALIDATE AI RESPONSE

export function validatePlan(r, s, d) {
    if (
        d?.requestId !== s.requestId ||
        s.round !== r.round ||
        !s.upcoming.length ||
        s.upcoming[0].lot <= (r.lot || 0)
    ) {
        return null;
    }

    const first = s.upcoming[0].lot;

    const end = s.upcoming.at(-1).lot;

    // Ensure that the response matches the actual
    // unstarted player sequence.

    if (
        s.upcoming.some(
            x =>
                r.queue[
                    r.cursor +
                    x.lot -
                    (r.lot || 0) -
                    1
                ] !== x.player[0]
        )
    ) {
        return null;
    }

    const out = {
        version: s.version,
        round: s.round,
        first,
        end,
        requestId: s.requestId,
        soldIds: s.soldIds,
        teams: {}
    };

    for (const k of bots(r)) {
        const t = d.teams?.[k];

        if (
            !t ||
            !Number.isInteger(t.budget) ||
            t.budget < 0 ||
            !Array.isArray(t.bids)
        ) {
            return null;
        }

        const bids = {};

        for (const x of t.bids) {
            if (!Array.isArray(x)) {
                return null;
            }

            const [
                l,
                id,
                max,
                priority,
                ideal,
                interest,
                aggressive
            ] = x;

            if (
                !s.upcoming.some(
                    p =>
                        p.lot === l &&
                        p.player[0] === id
                ) ||
                bids[l] ||
                r.sold[id] ||
                !Number.isInteger(max) ||
                max < 0 ||
                max > 12500 ||
                !Number.isInteger(priority) ||
                priority < 0 ||
                priority > 5
            ) {
                return null;
            }

            bids[l] = {
                id,

                max,

                priority,

                ideal: Number.isInteger(ideal)
                    ? Math.max(
                        0,
                        Math.min(max, ideal)
                    )
                    : max,

                interest: Number.isFinite(interest)
                    ? Math.max(
                        0,
                        Math.min(100, interest)
                    )
                    : priority * 20,

                aggressive: aggressive === 1
            };
        }

        // Every AI team must cover all upcoming lots.

        if (
            Object.keys(bids).length !==
            s.upcoming.length
        ) {
            return null;
        }

        const roles = {};

        for (const p of s.teams[k].squad) {
            roles[p[2]] =
                (roles[p[2]] || 0) + 1;
        }

        out.teams[k] = {
            budget: Math.min(
                s.teams[k].purse,
                t.budget
            ),

            bids,

            roles
        };
    }

    return out;
}

// AI STRATEGY SCHEDULER
//
// Before auction: request lots 1-10.
// At lot 7: request lots 11-20.
// At lot 17: request lots 21-30.
// At lot 27: request lots 31-40.
//
// Strategies activate only between lots.
// No API request blocks an active bidding timer.

export function schedule(
    r,
    save,
    request = call,
    notify = () => {}
) {
    if (
        r.phase !== 'auction' ||
        !r.geminiRequired ||
        r.paused ||
        !bots(r).length ||
        pending.has(r)
    ) {
        return;
    }

    let first;

    if (r.current) {
        const end = r.activeStrategy?.end;

        if (
            !end ||
            r.lot < end - 3
        ) {
            return;
        }

        first = end + 1;

    } else if (r.strategyWaiting) {
        first = (r.lot || 0) + 1;

    } else {
        return;
    }

    const s = snapshot(r, first);

    if (!s.upcoming.length) {
        return;
    }

    // Do not request a batch already available.

    if (
        r.stagedStrategy?.round === r.round &&
        r.stagedStrategy.first === first
    ) {
        return;
    }

    const batch = `${r.round}:${first}`;

    if (r.strategyRequested === batch) {
        return;
    }

    r.strategyAttempt =
        (r.strategyAttempt || 0) + 1;

    s.requestId += `:${r.strategyAttempt}`;

    r.strategyRequested = batch;
    r.strategyStatus = 'pending';

    delete r.strategyError;

    pending.set(r, batch);

    save(r);

    const began = Date.now();

    // Host-only response notifications are delivered
    // through the server's notify callback.

    const report = data => {
        try {
            notify(r, data);
        } catch {
            // Debug notifications must never
            // interfere with the auction.
        }
    };

    const run = async () => {
        let d;

        try {
            d = await request(
                'STRATEGY',
                strategyPrompt(s)
            );

            // Ignore responses for completed rounds.

            if (
                r.phase !== 'auction' ||
                r.round !== s.round
            ) {
                return;
            }

            const plan = validatePlan(r, s, d);

            if (!plan) {
                throw Error(
                    'Incomplete or invalid AI strategy; retry required'
                );
            }

            // Stage the strategy without changing
            // the currently active player's strategy.

            r.stagedStrategy = plan;

            r.strategyStatus = 'staged';

            r.strategyLatencyMs =
                Date.now() - began;

            save(r);

            // Send the actual AI response to
            // the authenticated host.

            report({
                requestId: s.requestId,

                first,

                last: s.upcoming.at(-1).lot,

                latencyMs: r.strategyLatencyMs,

                accepted: true,

                response: rawResponse(d)
            });

        } catch (e) {
            if (
                r.phase === 'auction' &&
                r.round === s.round
            ) {
                r.strategyStatus = 'error';

                r.strategyError = String(
                    e.message ||
                    'AI strategy request failed'
                ).slice(0, 250);

                save(r);

                // Also expose invalid model responses
                // for host debugging.

                if (
                    d !== undefined ||
                    e.responseText
                ) {
                    report({
                        requestId: s.requestId,

                        first,

                        last: s.upcoming.at(-1).lot,

                        latencyMs:
                            Date.now() - began,

                        accepted: false,

                        response:
                            e.responseText ??
                            rawResponse(d)
                    });
                }
            }

        } finally {
            pending.delete(r);
        }
    };

    // Execute asynchronously without blocking bidding.

    void run().catch(
        () => pending.delete(r)
    );
}

// HOST RETRY AFTER AI FAILURE

export function retryStrategy(r) {
    if (
        pending.has(r) ||
        r.strategyStatus !== 'error'
    ) {
        throw Error(
            'No failed strategy to retry'
        );
    }

    delete r.strategyRequested;
    delete r.strategyError;

    r.strategyStatus = 'retry';
}
