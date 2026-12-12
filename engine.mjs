
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// PLAYER DATABASE

export const PLAYERS = JSON.parse(
    readFileSync(
        process.env.PLAYERS_JSON_PATH ||
        new URL('./players.json', import.meta.url),
        'utf8'
    )
);

if (!Array.isArray(PLAYERS) || !PLAYERS.length) {
    throw Error('Invalid player catalog');
}

const seenIds = new Set();

for (const p of PLAYERS) {
    if (
        !Number.isInteger(p.id) ||
        seenIds.has(p.id) ||
        typeof p.name !== 'string' ||
        !['BAT', 'WK', 'AR', 'BOWL'].includes(p.role) ||
        !Number.isFinite(p.rating) ||
        p.rating < 70 ||
        p.rating > 100 ||
        typeof p.overseas !== 'boolean'
    ) {
        throw Error('Invalid catalog player: ' + p.name);
    }

    seenIds.add(p.id);

    // Base price depends exclusively on rating.
    p.base =
        p.rating >= 94 ? 200 :
        p.rating >= 91 ? 150 :
        p.rating >= 88 ? 100 :
        p.rating >= 85 ? 75 :
        p.rating >= 82 ? 50 :
        p.rating >= 79 ? 40 :
        p.rating >= 76 ? 30 : 20;

    if (!Number.isInteger(p.base) || p.base <= 0) {
        throw Error('Invalid base price');
    }

    // Remove previous auction prices.
    delete p.history;
}

export const P = Object.fromEntries(
    PLAYERS.map(p => [p.id, p])
);

// FRANCHISES

export const TEAMS = {
    CSK: 'Chennai Super Kings',
    MI: 'Mumbai Indians',
    RCB: 'Royal Challengers Bengaluru',
    KKR: 'Kolkata Knight Riders',
    GT: 'Gujarat Titans',
    SRH: 'Sunrisers Hyderabad',
    RR: 'Rajasthan Royals',
    DC: 'Delhi Capitals',
    PBKS: 'Punjab Kings',
    LSG: 'Lucknow Super Giants'
};

export const keys = Object.keys(TEAMS);

export const ROLES = ['BAT', 'BOWL', 'WK', 'AR'];

export const SETS = [
    'Marquee',
    'Capped batsmen',
    'Capped bowlers',
    'Capped wicketkeepers',
    'Capped all-rounders',
    'Uncapped batsmen',
    'Uncapped bowlers',
    'Uncapped wicketkeepers',
    'Uncapped all-rounders',
    'Accelerated auction',
    'Final completion'
];

export const setNo = p =>
    p.rating > 93
        ? 0
        : 1 + ROLES.indexOf(p.role) + (p.capped ? 0 : 4);

export const ORDER = PLAYERS.slice()
    .sort((a, b) =>
        setNo(a) - setNo(b) ||
        b.rating - a.rating ||
        a.name.localeCompare(b.name)
    )
    .map(p => p.id);

// SEEDED RANDOM NUMBER GENERATOR

export function rng(seed) {
    let x = createHash('sha256')
        .update(String(seed))
        .digest()
        .readUInt32LE(0) || 1;

    return () => {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;

        return (x >>> 0) / 4294967296;
    };
}

// RANDOMIZE EVERY AUCTION SET

export function shuffled(ids, seed) {
    const out = [...ids];
    const random = rng(seed);

    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));

        [out[i], out[j]] = [out[j], out[i]];
    }

    return out;
}

export function auctionOrder(seed) {
    return Array.from(
        { length: 9 },
        (_, i) => shuffled(
            ORDER.filter(id => setNo(P[id]) === i),
            `${seed}:set:${i}`
        )
    ).flat();
}

export const clock = () => Date.now() / 1000;

// CURRENT AUCTION SET

export function currentPool(r) {
    if (r.phase !== 'auction') return null;

    const focus =
        r.current ??
        r.queue[r.cursor - 1] ??
        r.queue[r.cursor];

    if (!P[focus]) return null;

    const index = r.round ? 9 : setNo(P[focus]);

    const ids = r.round
        ? [...r.queue]
        : r.queue.filter(id => setNo(P[id]) === index);

    return {
        index,
        name: SETS[index],
        ids,
        pending: r.queue.slice(r.cursor)
            .filter(id => ids.includes(id))
    };
}

// SELECTABLE TIMER

export const bidWindow = r =>
    r.bidSeconds === 3 ? 3 : 5;

export function setBidWindow(
    r,
    team,
    seconds,
    now = clock()
) {
    if (
        team !== r.host ||
        !['lobby', 'auction'].includes(r.phase)
    ) {
        throw Error(
            'Only the host can change the bidding timer'
        );
    }

    if (seconds !== 3 && seconds !== 5) {
        throw Error('Choose 3 or 5 seconds');
    }

    if (seconds === bidWindow(r)) return false;

    if (
        r.phase === 'auction' &&
        r.current &&
        !r.paused &&
        now >= r.deadline
    ) {
        throw Error(
            'Current window expired; try on the next player'
        );
    }

    r.bidSeconds = seconds;

    if (r.phase === 'auction' && r.current) {
        if (r.paused) {
            r.remain = seconds;
        } else {
            r.deadline = now + seconds;
        }
    }

    if (r.phase === 'lobby') {
        r.remain = seconds;
    }

    event(
        r,
        'timer',
        `Host set bidding window to ${seconds}s`
    );

    return true;
}

// SQUAD VALIDATION

export const counts = ids => {
    let a = [0, 0, 0, 0, 0];

    for (let id of ids) {
        let p = P[id];

        a[+p.overseas]++;

        if (p.role === 'WK') a[2]++;

        if (['BOWL', 'AR'].includes(p.role)) {
            a[3]++;

            if (!p.overseas) a[4]++;
        }
    }

    return a;
};

export const valid = ids => {
    let [i, o, w, b, ib] = counts(ids);

    return (
        ids.length >= 18 &&
        ids.length <= 24 &&
        i >= 12 &&
        i <= 18 &&
        o >= 6 &&
        o <= 8 &&
        w >= 1 &&
        b >= 5 &&
        ib >= 2
    );
};

export const strength = ids =>
    Math.round(
        10 *
        ids.reduce((s, i) => s + P[i].rating, 0) /
        Math.max(1, ids.length)
    ) / 10;

export const xiValid = (ids, squad) =>
    Array.isArray(ids) &&
    ids.length === 11 &&
    new Set(ids).size === 11 &&
    ids.every(i => squad.includes(i)) &&
    counts(ids)[1] <= 4 &&
    counts(ids)[2] >= 1 &&
    counts(ids)[3] >= 5;

// OPTIMAL PLAYING XI

export function bestXI(squad) {
    let dp = new Map([
        ['0,0,0,0', { s: 0, ids: [] }]
    ]);

    for (let id of squad) {
        let p = P[id];

        for (let [key, v] of [...dp]) {
            let [n, o, w, b] =
                key.split(',').map(Number);

            if (
                n >= 11 ||
                o + +p.overseas > 4
            ) continue;

            let k = [
                n + 1,
                o + +p.overseas,
                Math.min(
                    1,
                    w + +(p.role === 'WK')
                ),
                Math.min(
                    5,
                    b + +['BOWL', 'AR'].includes(p.role)
                )
            ].join(',');

            let s =
                v.s +
                p.rating +
                (p.role === 'AR' ? 2 : 0);

            if (!dp.has(k) || dp.get(k).s < s) {
                dp.set(k, {
                    s,
                    ids: [...v.ids, id]
                });
            }
        }
    }

    let out = [...dp]
        .filter(([k]) =>
            k.startsWith('11,') &&
            k.endsWith(',1,5')
        )
        .map(x => x[1])
        .sort((a, b) => b.s - a.s)[0];

    if (!out) {
        throw Error('No valid XI');
    }

    return out.ids.sort((a, b) =>
        ['BAT', 'WK', 'AR', 'BOWL']
            .indexOf(P[a].role) -
        ['BAT', 'WK', 'AR', 'BOWL']
            .indexOf(P[b].role) ||
        P[b].rating - P[a].rating
    );
}

// CREATE NEW ROOM

export function newRoom(code, seed, demo = false) {
    return {
        code,
        seed,
        demo,
        phase: 'lobby',
        host: null,

        teams: Object.fromEntries(
            keys.map(k => [
                k,
                {
                    owner: null,
                    device: null,
                    ready: false,
                    purse: 12500,
                    squad: [],
                    xi: [],
                    captain: null,
                    keeper: null,
                    impact: null
                }
            ])
        ),

        queue: auctionOrder(seed),

        lot: 0,
        cursor: 0,
        sold: {},
        unsold: [],
        current: null,
        highest: null,
        bid: 0,
        deadline: 0,
        paused: false,
        bidSeconds: 5,
        remain: 5,
        events: [],
        version: 0,
        round: 0,
        matches: [],
        champion: null,
        ai_mode: 'Adaptive competitive AI',
        nominations: []
    };
}

// BUDGET RESERVATION

const cat = id =>
    +P[id].overseas * 3 +
    (
        P[id].role === 'WK'
            ? 1
            : ['BOWL', 'AR'].includes(P[id].role)
                ? 2
                : 0
    );

const groups = pool => {
    let g = Array.from(
        { length: 6 },
        () => []
    );

    for (let id of pool.sort((a, b) =>
        P[a].base - P[b].base ||
        P[b].rating - P[a].rating ||
        a - b
    )) {
        g[cat(id)].push(id);
    }

    return g;
};

function options(g, offset, min, max) {
    let a = g.slice(offset, offset + 3);

    let pref = a.map(x =>
        x.reduce(
            (r, id) => (
                r.push(r.at(-1) + P[id].base),
                r
            ),
            [0]
        )
    );

    let out = [];

    for (let n = min; n <= max; n++) {
        for (
            let x = 0;
            x <= Math.min(n, a[0].length);
            x++
        ) {
            for (
                let y = 0;
                y <= Math.min(n - x, a[1].length);
                y++
            ) {
                let z = n - x - y;

                if (z <= a[2].length) {
                    out.push([
                        pref[0][x] +
                        pref[1][y] +
                        pref[2][z],
                        x,
                        y,
                        z,
                        n
                    ]);
                }
            }
        }
    }

    return out;
}

// MINIMUM FEASIBLE SQUAD COMPLETION

export function cheapest(ids, g) {
    let [i, o, w, b, ib] = counts(ids);

    let di = Math.max(0, 12 - i);
    let doo = Math.max(0, 6 - o);

    if (
        ids.length > 24 ||
        i > 18 ||
        o > 8 ||
        ids.length + di + doo > 24
    ) {
        return null;
    }

    if (valid(ids)) {
        return { cost: 0, ids: [] };
    }

    let extra = Math.min(
        24 - ids.length - di - doo,
        Math.max(0, 1 - w) +
        Math.max(0, 5 - b) +
        Math.max(0, 2 - ib)
    );

    let best = null;

    for (let lim of extra ? [0, extra] : [0]) {
        let ia = options(
            g,
            0,
            di,
            Math.min(18 - i, di + lim)
        );

        let oa = options(
            g,
            3,
            doo,
            Math.min(8 - o, doo + lim)
        );

        for (let a of ia) {
            if (ib + a[3] < 2) continue;

            for (let c of oa) {
                if (
                    a[4] + c[4] > 24 - ids.length ||
                    w + a[2] + c[2] < 1 ||
                    b + a[3] + c[3] < 5
                ) continue;

                let cost = a[0] + c[0];

                if (!best || cost < best.cost) {
                    best = {
                        cost,
                        parts: [
                            ...a.slice(1, 4),
                            ...c.slice(1, 4)
                        ]
                    };
                }
            }
        }

        if (best) break;
    }

    return best
        ? {
            cost: best.cost,
            ids: best.parts.flatMap(
                (n, j) => g[j].slice(0, n)
            )
        }
        : null;
}

// CHECK ALL TEN FRANCHISES

export function witness(
    r,
    buyer = null,
    pid = null,
    price = 0
) {
    let pool = ORDER.filter(
        i => !r.sold[i] && i !== pid
    );

    let ids = {};
    let budgets = {};

    for (let k of keys) {
        ids[k] = [
            ...r.teams[k].squad,
            ...(k === buyer && pid ? [pid] : [])
        ];

        budgets[k] =
            r.teams[k].purse -
            (k === buyer ? price : 0);

        if (budgets[k] < 0) return null;
    }

    let byBudget = [...keys].sort(
        (a, b) => budgets[a] - budgets[b]
    );

    const need = k =>
        counts(ids[k]).reduce(
            (s, v, j) =>
                s + Math.max(
                    0,
                    [12, 6, 1, 5, 2][j] - v
                ),
            0
        );

    let orders = [
        ...(buyer
            ? [[
                ...byBudget.filter(k => k !== buyer),
                buyer
            ]]
            : []),

        byBudget,

        [...keys].sort(
            (a, b) =>
                need(b) - need(a) ||
                budgets[a] - budgets[b]
        ),

        keys
    ];

    for (let order of orders) {
        let g = groups([...pool]);
        let out = {};
        let ok = true;

        for (let k of order) {
            let a = cheapest(ids[k], g);

            if (!a || a.cost > budgets[k]) {
                ok = false;
                break;
            }

            out[k] = a;

            for (let i of a.ids) {
                g[cat(i)].splice(
                    g[cat(i)].indexOf(i),
                    1
                );
            }
        }

        if (ok) return out;
    }

    return null;
}

// MAXIMUM LEGAL BID

const caches = new WeakMap();

export function maxBid(r, k, pid) {
    let key =
        `${pid}:${Object.keys(r.sold).length}`;

    let entry = caches.get(r);

    if (!entry || entry.key !== key) {
        entry = {
            key,
            values: {}
        };

        caches.set(r, entry);
    }

    if (k in entry.values) {
        return entry.values[k];
    }

    let t = r.teams[k];
    let p = P[pid];
    let [i, o] = counts(t.squad);
    let v = 0;

    if (
        t.squad.length < 24 &&
        (p.overseas ? o < 8 : i < 18)
    ) {
        let w = witness(r, k, pid, 0);

        if (w) {
            v = Math.max(
                0,
                t.purse - w[k].cost
            );
        }
    }

    return entry.values[k] = v;
}

// STANDARD AND AGGRESSIVE BIDS

export const nextBid = r =>
    !r.current
        ? 0
        : !r.highest
            ? P[r.current].base
            : r.bid + [
                [2000, 100],
                [1000, 50],
                [500, 25],
                [200, 20],
                [100, 10],
                [0, 5]
            ].find(([x]) => r.bid >= x)[1];

export const aggressiveBid = r =>
    !r.current
        ? 0
        : r.highest
            ? r.bid + 2 * (nextBid(r) - r.bid)
            : nextBid(r) + 5;

// AUCTION EVENTS

export function event(r, kind, text, extra = {}) {
    r.events.push({
        kind,
        text,
        at: clock(),
        ...extra
    });

    r.events = r.events.slice(-500);
    r.version++;
}

// START AUCTION

export function start(r, now = clock()) {
    r.phase = 'auction';

    event(
        r,
        'start',
        r.geminiRequired
            ? 'Preparing first AI strategy'
            : 'The mega auction is live'
    );

    advance(r, now);
}

// NEXT PLAYER AND GEMINI SYNCHRONIZATION

export function advance(r, now) {
    if (r.cursor >= r.queue.length) {
        if (
            !r.round &&
            r.unsold.length &&
            !keys.every(
                k => r.teams[k].squad.length === 24
            )
        ) {
            r.round = 1;

            r.queue = shuffled(
                [...new Set(r.unsold)],
                `${r.seed}:accelerated`
            ).sort(
                (a, b) =>
                    +!r.nominations.includes(a) -
                    +!r.nominations.includes(b)
            );

            delete r.activeStrategy;
            delete r.previousStrategy;
            delete r.stagedStrategy;
            delete r.strategyRequested;
            delete r.strategyError;

            r.cursor = 0;
            r.unsold = [];

            event(
                r,
                'set',
                'Accelerated auction: unsold players restart at base price'
            );
        } else {
            finish(r);
            return;
        }
    }

    const nextLot = (r.lot || 0) + 1;
    const nextId = r.queue[r.cursor];

    const covers = plan =>
        plan?.round === r.round &&
        keys
            .filter(k => !r.teams[k].owner)
            .every(
                k =>
                    plan.teams?.[k]
                        ?.bids?.[nextLot]
                        ?.id === nextId
            );

    // Activate strategies only between auction lots.
    if (covers(r.stagedStrategy)) {
        r.previousStrategy = r.activeStrategy;
        r.activeStrategy = r.stagedStrategy;

        delete r.stagedStrategy;

        r.strategyStatus = 'active';
    }

    // Never start a Gemini-controlled lot without a strategy.
    if (
        r.geminiRequired &&
        !covers(r.activeStrategy)
    ) {
        if (!r.strategyWaiting) {
            r.strategyWaiting = true;
            r.version++;
        }

        r.deadline = 0;

        return;
    }

    r.strategyWaiting = false;
    r.current = r.queue[r.cursor++];
    r.lot = nextLot;
    r.skipVotes = [];
    r.bid = 0;
    r.highest = null;

    r.deadline = now + bidWindow(r);
    r.bot_at = now + botDelay(r);

    r.version++;
}

// PROCESS BID

export function bid(
    r,
    k,
    amount,
    now,
    expected,
    version
) {
    if (
        r.phase !== 'auction' ||
        r.paused ||
        !r.current ||
        now >= r.deadline
    ) {
        throw Error('Bidding window closed');
    }

    if (
        expected !== undefined &&
        expected !== r.current
    ) {
        throw Error('Player has changed');
    }

    if (
        version !== undefined &&
        version !== r.version
    ) {
        throw Error(
            'Bid state changed; try again'
        );
    }

    if (k === r.highest) {
        throw Error(
            'You already lead the bidding'
        );
    }

    if (
        amount !== nextBid(r) &&
        amount !== aggressiveBid(r)
    ) {
        throw Error(
            'Price changed; use the next legal bid'
        );
    }

    if (amount > maxBid(r, k, r.current)) {
        throw Error(
            'Bid blocked: purse, slot limit or reserved squad completion'
        );
    }

    if (r.skipVotes?.includes(k)) {
        throw Error(
            'Cancel skip before bidding'
        );
    }

    r.highest = k;
    r.bid = amount;

    r.deadline = now + bidWindow(r);
    r.bot_at = now + botDelay(r);

    event(
        r,
        'bid',
        `${k} bids ₹${amount / 100} Cr`,
        {
            team: k,
            price: amount,
            player: r.current
        }
    );
}

// FINALIZE CURRENT PLAYER

export function sell(r, now) {
    let id = r.current;
    let k = r.highest;

    if (k) {
        let t = r.teams[k];

        t.purse -= r.bid;
        t.squad.push(id);

        r.sold[id] = {
            team: k,
            price: r.bid,
            sequence: r.version
        };

        event(
            r,
            'sold',
            `${P[id].name} → ${k} · ₹${r.bid / 100} Cr`,
            {
                player: id,
                team: k,
                price: r.bid
            }
        );
    } else {
        r.unsold.push(id);

        event(
            r,
            'unsold',
            P[id].name + ' remains unsold',
            { player: id }
        );
    }

    r.current = null;
    r.highest = null;
    r.bid = 0;
    r.deadline = now + 0.8;
}

// AUTOMATIC PLAYING XI

export function optimize(t, eligible = t.squad) {
    t.xi = bestXI(eligible);

    t.keeper = t.xi.find(
        i => P[i].role === 'WK'
    );

    t.captain = [...t.xi].sort(
        (a, b) => P[b].rating - P[a].rating
    )[0];

    t.impact = null;
}

// FINAL SQUAD COMPLETION

export function finish(r) {
    let w = witness(r);

    if (!w) {
        r.phase = 'blocked';

        event(
            r,
            'error',
            'No valid completion allocation found'
        );

        return;
    }

    for (let k of keys) {
        let t = r.teams[k];

        for (let i of w[k].ids) {
            t.squad.push(i);
            t.purse -= P[i].base;

            r.sold[i] = {
                team: k,
                price: P[i].base,
                sequence: r.version
            };

            event(
                r,
                'completion',
                `${P[i].name} → ${k} at base price`,
                {
                    player: i,
                    team: k,
                    price: P[i].base
                }
            );
        }

        optimize(t);

        if (!valid(t.squad)) {
            throw Error('Invalid completion');
        }
    }

    r.unsold = ORDER.filter(i => !r.sold[i]);
    r.current = null;
    r.highest = null;
    r.phase = 'selection';

    event(
        r,
        'complete',
        'All ten squads complete. Select your playing XI.'
    );
}

// ADAPTIVE AI VALUATION

const defaultRoleTargets = {
    BAT: 5,
    WK: 2,
    BOWL: 6,
    AR: 5
};

const roleBudget = {
    BAT: 0.31,
    WK: 0.14,
    BOWL: 0.33,
    AR: 0.22
};

const clip = (n, a, b) =>
    Math.max(a, Math.min(b, n));

const botDelay = r =>
    0.62 +
    0.52 * rng(
        `${r.seed}:delay:${r.version}`
    )();

const snapshotCache = new WeakMap();

// CURRENT GAME MARKET ANALYSIS

function market(r) {
    let n = Object.keys(r.sold).length;
    let old = snapshotCache.get(r);

    if (old && old.n === n) return old;

    let pool = PLAYERS.filter(
        p => !r.sold[p.id]
    );

    let byRole = Object.fromEntries(
        ROLES.map(role => [
            role,
            pool.filter(p => p.role === role)
        ])
    );

    let demand = Object.fromEntries(
        ROLES.map(role => [
            role,
            keys.reduce(
                (sum, k) =>
                    sum + Math.max(
                        0,
                        defaultRoleTargets[role] -
                        r.teams[k].squad.filter(
                            id => P[id].role === role
                        ).length
                    ),
                0
            )
        ])
    );

    let spent = Object.values(r.sold)
        .reduce((a, b) => a + b.price, 0);

    let expected = Object.keys(r.sold)
        .reduce(
            (a, id) => a + reference(P[id]),
            0
        );

    let inflation = n >= 8
        ? clip(
            spent / Math.max(1, expected),
            0.86,
            1.18
        )
        : 1;

    let out = {
        n,
        byRole,
        demand,
        inflation
    };

    snapshotCache.set(r, out);

    return out;
}

// NO HISTORICAL AUCTION PRICE DEPENDENCE

function reference(p) {
    return Math.max(
        p.base,
        Math.round(
            25 +
            2200 * ((p.rating - 70) / 30) ** 3
        )
    );
}

// RECENT CRICKET PERFORMANCE

function form(p) {
    let s = p.stats?.['2026'];

    if (!s) return 1;

    if (p.role === 'BOWL') {
        return Number.isFinite(s.wickets)
            ? clip(
                1 + (s.wickets - 15) * 0.005,
                0.94,
                1.08
            )
            : 1;
    }

    let v = 1;

    if (Number.isFinite(s.runs)) {
        v += clip(
            (s.runs - 350) / 5000,
            -0.04,
            0.06
        );
    }

    if (Number.isFinite(s.strike_rate)) {
        v += clip(
            (s.strike_rate - 140) / 1000,
            -0.025,
            0.04
        );
    }

    return clip(v, 0.94, 1.08);
}

// DYNAMIC PLAYER VALUATION

export function valuation(r, k, p) {
    let t = r.teams[k];

    let [i, o, w, b, ib] = counts(t.squad);

    let ids = t.squad;
    let plan = defaultRoleTargets;
    let n = ids.length;

    let own = ids.filter(
        id => P[id].role === p.role
    );

    let need = Math.max(
        0,
        plan[p.role] - own.length
    );

    let m = market(r);
    let ref = reference(p);

    let alternatives = m.byRole[p.role].filter(
        q =>
            q.id !== p.id &&
            q.rating >= p.rating - 3 &&
            q.overseas === p.overseas
    ).length;

    let demand = m.demand[p.role];

    let scarcity = clip(
        1 +
        (
            demand /
            Math.max(1, m.byRole[p.role].length) -
            0.8
        ) * 0.18 +
        (alternatives < 4 ? 0.11 : 0),
        0.91,
        1.22
    );

    let roleFit = need ? 1.13 : 0.56;

    if (
        own.length &&
        own.every(id => P[id].rating >= p.rating)
    ) {
        roleFit *= 0.91;
    }

    if (p.role === 'WK' && !w) {
        roleFit *= 1.24;
    }

    if (
        ['BOWL', 'AR'].includes(p.role) &&
        b < 5
    ) {
        roleFit *= 1.09;
    }

    if (
        ['BOWL', 'AR'].includes(p.role) &&
        !p.overseas &&
        ib < 2
    ) {
        roleFit *= 1.06;
    }

    let nationality = p.overseas
        ? (o < 6 ? 1.13 : 0.84)
        : (i < 12 ? 1.11 : 0.94);

    if (
        p.overseas &&
        ids.filter(
            id =>
                P[id].overseas &&
                P[id].rating >= p.rating
        ).length >= 4
    ) {
        nationality *= 0.76;
    }

    let spentRole = own.reduce(
        (sum, id) =>
            sum + (r.sold[id]?.price || 0),
        0
    );

    let budgetPressure = clip(
        1 +
        (12500 * roleBudget[p.role] - spentRole) /
        12500,
        0.82,
        1.16
    );

    let elite = ids.filter(
        id => P[id].rating >= 93
    ).length;

    let eliteFactor = p.rating >= 93
        ? (
            elite < 2
                ? 1.19
                : elite >= 4
                    ? 0.70
                    : 1
        )
        : 1;

    let rivals = (r.events || [])
        .filter(
            e =>
                e.kind === 'bid' &&
                e.player === p.id &&
                e.team !== k
        )
        .slice(-12);

    let rivalCount = new Set(
        rivals.map(e => e.team)
    ).size;

    let contested =
        need && alternatives < 6
            ? 1 + Math.min(
                0.06,
                rivalCount * 0.015
            )
            : 1;

    let value =
        ref *
        roleFit *
        nationality *
        scarcity *
        budgetPressure *
        eliteFactor *
        form(p) *
        m.inflation *
        contested *
        (
            0.93 +
            0.14 * rng(
                `${r.seed}:value:${k}:${p.id}`
            )()
        );

    // Protect money for future players.

    let remaining = Math.max(
        0,
        18 - n - 1
    );

    let afterI = i + +!p.overseas;
    let afterO = o + +p.overseas;

    let mandatory =
        Math.max(0, 12 - afterI) +
        Math.max(0, 6 - afterO);

    let reserveSlots = Math.max(
        remaining,
        mandatory
    );

    let futurePerSlot =
        r.round
            ? 95
            : p.rating >= 93
                ? 260
                : p.rating >= 85
                    ? 190
                    : 110;

    let pace = Math.max(
        p.base,
        t.purse - reserveSlots * futurePerSlot
    );

    let share = n < 8
        ? (p.rating >= 93 ? 0.25 : 0.17)
        : n < 15
            ? 0.28
            : 0.55;

    if (n >= 18) share = 0.42;

    let slotCap = Math.max(
        p.base,
        Math.floor(t.purse * share)
    );

    if (
        n < 18 &&
        need &&
        (p.overseas ? o < 6 : i < 12)
    ) {
        value = Math.max(value, p.base);
    }

    if (
        n >= 18 &&
        !need &&
        p.rating < 85
    ) {
        value = Math.min(value, p.base);
    }

    return Math.max(
        0,
        Math.floor(
            Math.min(
                value,
                pace,
                slotCap,
                t.purse
            )
        )
    );
}

// GEMINI STRATEGY AND BUDGET SAFEGUARDS

export function strategyCap(r, k, p) {
    const plan = r.activeStrategy;

    const item =
        plan?.teams?.[k]?.bids?.[r.lot];

    const local = valuation(r, k, p);
    const t = r.teams[k];

    // Maximum marquee expenditure: 55 crore.
    const eliteSpent = t.squad
        .filter(id => P[id].rating > 93)
        .reduce(
            (sum, id) =>
                sum + (r.sold[id]?.price || 0),
            0
        );

    const marqueeCap =
        p.rating > 93 && r.round === 0
            ? Math.max(0, 5500 - eliteSpent)
            : Infinity;

    // Maximum individual AI purchase: 25 crore.
    const guard = Math.min(
        local,
        marqueeCap,
        2500,
        t.purse
    );

    if (item?.id === p.id) {
        const spent = Object.entries(r.sold)
            .filter(
                ([id, x]) =>
                    x.team === k &&
                    !(plan.soldIds || []).includes(id)
            )
            .reduce(
                (a, [id, x]) => a + x.price,
                0
            );

        const own = t.squad.filter(
            id => P[id].role === p.role
        ).length;

        const added = Math.max(
            0,
            own -
            (plan.teams[k].roles[p.role] || 0)
        );

        return Math.max(
            0,
            Math.floor(
                Math.min(
                    item.max * Math.pow(0.85, added),
                    plan.teams[k].budget - spent,
                    guard
                )
            )
        );
    }

    // No random bidding in Gemini-controlled rooms.
    return r.geminiRequired
        ? 0
        : Math.max(0, Math.floor(guard));
}

function strategyItem(r, k, p) {
    const item =
        r.activeStrategy
            ?.teams?.[k]
            ?.bids?.[r.lot];

    return item?.id === p.id
        ? item
        : undefined;
}

// REAL-TIME AI BIDDING LOOP

export function tick(r, now = clock()) {
    if (
        r.phase !== 'auction' ||
        r.paused
    ) {
        return false;
    }

    if (!r.current) {
        if (now >= r.deadline) {
            const version = r.version;
            const phase = r.phase;

            advance(r, now);

            return (
                r.version !== version ||
                r.phase !== phase
            );
        }

        return false;
    }

    if (now >= r.deadline) {
        sell(r, now);
        return true;
    }

    if (now < r.bot_at) return false;

    let amount = nextBid(r);
    let p = P[r.current];

    let random = rng(
        `${r.seed}:${r.version}`
    );

    let choices = keys
        .filter(k =>
            !r.teams[k].owner &&
            k !== r.highest &&
            r.teams[k].purse >= amount
        )
        .map(k => ({
            k,
            v: strategyCap(r, k, p),
            jitter: 0.88 + 0.24 * random(),
            priority:
                strategyItem(r, k, p)?.priority ?? 3
        }))
        .filter(c => c.v >= amount)
        .sort(
            (a, b) =>
                b.v *
                b.jitter *
                (0.8 + 0.08 * b.priority) -
                a.v *
                a.jitter *
                (0.8 + 0.08 * a.priority)
        );

    for (let { k } of choices) {
        try {
            const aggressive =
                aggressiveBid(r) <= Math.min(
                    strategyCap(r, k, p),
                    maxBid(r, k, p.id)
                ) &&
                random() < (
                    strategyItem(r, k, p)?.aggressive
                        ? 0.65
                        : 0.25
                );

            bid(
                r,
                k,
                aggressive
                    ? aggressiveBid(r)
                    : amount,
                now
            );

            return true;
        } catch {
            // Try the next eligible AI franchise.
        }
    }

    r.bot_at = now + 0.65;

    return false;
}
