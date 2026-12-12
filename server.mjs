import {coverage,hasHistory} from './historical.mjs';
import {schedule,retryStrategy} from './gemini.mjs';
import {Worker} from 'node:worker_threads';
import {analyzeTournament} from './tournament-analysis.mjs';
import {voiceAction, voiceDisconnect, voiceRateOK, VOICE_ACTIONS} from './voice.mjs';
import {readFileSync} from 'node:fs';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    P,
    PLAYERS,
    keys,
    counts,
    valid,
    strength,
    newRoom,
    clock,
    event,
    start,
    tick,
    maxBid,
    nextBid, aggressiveBid,
    bid,
    sell,
    finish,
    xiValid,
    optimize,
    bidWindow,
    setBidWindow,
    currentPool
} from './engine.mjs';

import {
    standings,
    leaders,
    fixture
} from './simulation.mjs';

// DATABASE

const here = dirname(fileURLToPath(import.meta.url));

const dbPath =
    process.env.DATABASE_PATH ||
    resolve(here, 'data', 'arena.sqlite');

if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
}

const db = new DatabaseSync(dbPath);

db.exec(`
    PRAGMA journal_mode=WAL;

    CREATE TABLE IF NOT EXISTS rooms (
        code TEXT PRIMARY KEY,
        state TEXT NOT NULL
    )
`);

const put = db.prepare(`
    INSERT INTO rooms VALUES (?, ?)
    ON CONFLICT(code)
    DO UPDATE SET state = excluded.state
`);

const rooms = new Map(
    db.prepare('SELECT code,state FROM rooms')
        .all()
        .map(x => [
            x.code,
            JSON.parse(x.state)
        ])
);

const sockets = new Map();
const activeWorkers = new Map();
const logoDir=resolve(process.env.TEAM_LOGOS_PATH||resolve(here,'public/logos'));
const teamCatalog=JSON.parse(readFileSync(new URL('./teams.json',import.meta.url),'utf8'));
function teamMetadata(){return Object.fromEntries(keys.map(k=>{const t=teamCatalog[k];const file=['png','webp','svg'].map(ext=>k.toLowerCase()+'.'+ext).find(f=>existsSync(resolve(logoDir,f)));return [k,{...t,logo:file?'/logos/'+file:null,logoAvailable:!!file}];}));}


// RESTORE PREVIOUS AUCTIONS

for (let r of rooms.values()) {
    r.bidSeconds = bidWindow(r);

    r.ai_mode = 'Adaptive competitive AI'; delete r.evaluation; delete r.evaluationPending; delete r.evaluationError; r.analysisPending=false; r.simulationPending=false; if(!r.geminiRequired){delete r.activeStrategy;delete r.previousStrategy;delete r.stagedStrategy;delete r.strategyRequested;r.strategyStatus='local';}else if(r.strategyStatus==='pending'||r.strategyStatus==='queued'){r.strategyStatus='retry';delete r.strategyRequested;}

    if (r.phase === 'auction') {
        r.paused = true;
        r.remain = bidWindow(r);

        event(
            r,
            'pause',
            'Server recovered; host may resume'
        );
    }

    save(r);
}

// EXPRESS SERVER

const app = express();

const server = createServer(app);

const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 65536
});

app.disable('x-powered-by');

app.use(
    express.json({ limit: '16kb' })
);

// CORS CONFIGURATION

const allowed = new Set([


    ...(process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map(x => x.trim().replace(/\/$/, ''))
        .filter(Boolean)
]);

function originOK(req) {
    let o = req.headers.origin;

    if (!o) return true;

    try {
        let u = new URL(o);

        return (
            ['http:', 'https:'].includes(u.protocol) &&
            u.origin === o &&
            (
                allowed.has(o) ||
                u.host === req.headers.host
            )
        );
    } catch {
        return false;
    }
}

app.use((req, res, next) => {
    if (!originOK(req)) {
        return res.status(403).send(
            'Origin not allowed. Configure ALLOWED_ORIGINS on the server.'
        );
    }

    let o = req.headers.origin;

    if (o) {
        res.set({
            'Access-Control-Allow-Origin': o,

            'Vary': 'Origin',

            'Access-Control-Allow-Headers':
                'Content-Type, Authorization, X-Arena-Device',

            'Access-Control-Allow-Methods':
                'GET,POST,OPTIONS',

            'Access-Control-Max-Age': '600'
        });
    }

    res.set('Cache-Control', 'no-store');

    if (req.method === 'OPTIONS') {
        return res.sendStatus(204);
    }

    next();
});

// SESSION AUTHENTICATION

const digest = t =>
    createHash('sha256')
        .update(t)
        .digest('hex');

const secret = () =>
    randomBytes(32).toString('base64url');

const validSecret = x =>
    typeof x === 'string' &&
    /^[A-Za-z0-9_-]{32,128}$/.test(x);

const identity = (r, token, device) =>
    validSecret(token) && validSecret(device)
        ? keys.find(k =>
            r.teams[k].owner === digest(token) &&
            r.teams[k].device === digest(device)
        )
        : null;

// SAVE ROOM

function save(r) {
    put.run(
        r.code,
        JSON.stringify(r)
    );
}

// GENERATE PUBLIC ROOM STATE

function publicState(r) {
    let con = sockets.get(r.code) || new Map();

    let teams = {};

    for (let k of keys) {
        let {
            owner,
            device,
            ...t
        } = r.teams[k];

        let [i, o, w, b] = counts(t.squad);

        teams[k] = {
            ...t,

            human: !!owner,

            connected:
                con.get(k)?.readyState === WebSocket.OPEN,

            indian: i,
            overseas: o,
            wk: w,
            bowling: b,

            valid: valid(t.squad),

            rating: strength(t.squad),
            xiRating: strength(t.xi)
        };
    }

    let {
        seed,
        queue,
        events,
        bot_at,
        matches,
        actionIds,
        ...state
    } = r;

    let pool = currentPool(r);

    let out = {
        teamMetadata:teamMetadata(),
        voiceEnabled:r.voiceEnabled!==false,
        ...state,
        activeStrategy:undefined, stagedStrategy:undefined, previousStrategy:undefined,
        strategySource:r.phase!=='auction'?null:r.strategyWaiting?'waiting':r.geminiRequired?'gemini':keys.some(k=>!r.teams[k].owner)?'local':'human-only',
        geminiHostDebug:process.env.GEMINI_HOST_DEBUG==='true',
        aggressiveBid:aggressiveBid(r),

        teams,

        serverTime: clock(),

        events: events.slice(-60),

        total: queue.length,

        upcoming: queue.slice(
            r.cursor,
            r.cursor + 8
        ),

        setName: pool?.name || 'Transition',

        currentPool: pool,

        nextBid: nextBid(r),

        matches: matches.map(
            ({ innings, ...m }) => ({
                id:m.id,stage:m.stage,teams:m.teams,winner:m.winner,winningMargin:m.winningMargin,

                scores: innings.map(
                    ({ runs, wickets, balls }) => ({
                        runs,
                        wickets,
                        balls
                    })
                )
            })
        ),

        standings: standings(r)
    };

    if (matches.length) {
        out.leaders = leaders(r);
    }

    if (
        r.phase === 'auction' &&
        r.current &&
        !r.paused
    ) {
        out.maxBids = Object.fromEntries(
            keys
                .filter(k => r.teams[k].owner)
                .map(k => [
                    k,
                    maxBid(r, k, r.current)
                ])
        );
    }

    return out;
}

// WEBSOCKET MESSAGE DELIVERY

function send(ws, obj) {
    if (ws.readyState === WebSocket.OPEN) {
        if (ws.bufferedAmount > 1e6) {
            ws.close(1013, 'Slow client');
            return;
        }

        ws.send(JSON.stringify(obj));
    }
}

function broadcast(r) {
    let con = sockets.get(r.code);

    if (!con?.size) return;

    let state = publicState(r);

    for (let ws of con.values()) {
        send(ws, {
            type: 'state',
            state
        });
    }
}

// Raw model output is delivered only to the authenticated room host, never in public state.
function notifyGemini(r, data) {
    if(process.env.GEMINI_HOST_DEBUG!=='true')return;
    const hostSocket=sockets.get(r.code)?.get(r.host);
    if(hostSocket)send(hostSocket,{type:'gemini_response',...data});
}
function changed(r) {
    if(r.phase==='selection' && coverage.loaded && !r.coverageXIInitialized){
        r.coverageXIInitialized=true; for(const k of keys){const t=r.teams[k];if(!t.xi.every(hasHistory)){try{optimize(t,t.squad.filter(hasHistory));}catch{}}}
    }
    save(r);
    broadcast(r);
}

// ROOM LOOKUP

function room(req, res) {
    let r = rooms.get(
        String(req.params.code || '').toUpperCase()
    );

    if (!r) {
        res.status(404).send('Room not found');
    }

    return r;
}

// RATE LIMITING

if (process.env.RENDER) {
    app.set('trust proxy', 1);
}

const rate = new Map();

app.use('/api', (req, res, next) => {
    let k = req.ip;

    let now = Date.now();

    let v = rate.get(k);

    if (!v || now - v.start > 60000) {
        rate.set(
            k,
            v = {
                start: now,
                n: 0
            }
        );
    }

    if (++v.n > 180) {
        return res.status(429).send(
            'Too many requests'
        );
    }

    next();
});

// HEALTH CHECK

app.get('/api/teams',(req,res)=>res.json(teamMetadata()));
app.get('/logos/:filename',(req,res)=>{const f=req.params.filename;if(!/^(csk|mi|rcb|kkr|gt|srh|rr|dc|pbks|lsg)\.(png|webp|svg)$/.test(f))return res.sendStatus(404);const path=resolve(logoDir,f);if(!existsSync(path))return res.sendStatus(404);res.set('Cache-Control','public, max-age=3600');res.set('X-Content-Type-Options','nosniff');res.set('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; sandbox");res.sendFile(path);});
app.get('/healthz', (req, res) => {
    res.json({
        status: 'ok',
        rooms: rooms.size, historical:coverage.loaded, voiceProtocol:3, auctionProtocol:8, turnConfigured:!!(process.env.VOICE_TURN_URLS&&process.env.VOICE_TURN_SECRET)
    });
});

// PLAYER DATABASE

app.get('/api/history-coverage',(req,res)=>res.json(coverage));
app.get('/api/players', (req, res) => {
    res.json(PLAYERS);
});

// CREATE NEW ROOM

app.post('/api/rooms', (req, res) => {
    let {
        team: k,
        demo,
        device
    } = req.body || {};

    if (
        !keys.includes(k) ||
        !validSecret(device)
    ) {
        return res.status(400).send(
            'Select a franchise and use a supported browser'
        );
    }

    if(rooms.size>=100)return res.status(503).send("Room capacity reached");
    let code;

    do {
        code = randomBytes(3)
            .toString('hex')
            .toUpperCase();
    } while (rooms.has(code));

    let r = newRoom(
        code,
        secret(),
        demo === true
    );

    let token = secret();

    r.host = k;

    r.teams[k].owner = digest(token);

    r.teams[k].device = digest(device);

    rooms.set(code, r);

    save(r);

    res.json({
        code,
        token,
        team: k,
        state: publicState(r)
    });
});

// GET ROOM DETAILS

app.get('/api/rooms/:code', (req, res) => {
    let r = room(req, res);

    if (!r) return;

    res.json({
        code: r.code,
        phase: r.phase,

        teams: Object.fromEntries(
            keys.map(k => [
                k,
                !!r.teams[k].owner
            ])
        )
    });
});

// JOIN OR RECONNECT

app.post('/api/rooms/:code/join', (req, res) => {
    let r = room(req, res);

    if (!r) return;

    let {
        team: k,
        device,
        token
    } = req.body || {};

    if (!validSecret(device)) {
        return res.status(400).send(
            'Missing browser credential'
        );
    }

    let existing = identity(
        r,
        token,
        device
    );

    if (existing) {
        return res.json({
            code: r.code,
            token,
            team: existing,
            state: publicState(r)
        });
    }

    if (
        keys.some(k =>
            r.teams[k].device === digest(device)
        )
    ) {
        return res.status(409).send(
            'This browser already owns a franchise; reconnect with its original session'
        );
    }

    if (
        r.phase !== 'lobby' ||
        !keys.includes(k) ||
        r.teams[k].owner
    ) {
        return res.status(409).send(
            'Franchise unavailable or auction started'
        );
    }

    token = secret();

    r.teams[k].owner = digest(token);
    r.teams[k].device = digest(device);

    event(r, 'join', k + ' joined');

    changed(r);

    res.json({
        code: r.code,
        token,
        team: k,
        state: publicState(r)
    });
});

// MATCH SCORECARDS

app.get(
    '/api/rooms/:code/matches/:id',

    (req, res) => {
        let r = room(req, res);

        if (!r) return;

        let token = (
            req.headers.authorization || ''
        ).replace(/^Bearer /, '');

        if (
            !identity(
                r,
                token,
                req.headers['x-arena-device']
            )
        ) {
            return res.status(401).send(
                'Unauthorized'
            );
        }

        let m = r.matches[
            Number(req.params.id)
        ];

        if (!m) {
            return res.status(404).send(
                'Match not found'
            );
        }

        res.json(m);
    }
);

// Authenticated tournament views; match playback uses stored events.
app.get('/api/rooms/:code/:view',(req,res,next)=>{
 const view=req.params.view;if(!['standings','leaders','results','tournament-analysis'].includes(view))return next();
 const r=room(req,res);if(!r)return;
 if(!identity(r,(req.headers.authorization||'').replace(/^Bearer /,''),req.headers['x-arena-device']))return res.sendStatus(401);
 if(view==='standings')return res.json(standings(r));if(view==='leaders')return res.json(leaders(r));
 if(view==='tournament-analysis')return res.json({pending:!!r.analysisPending,analysis:r.tournamentAnalysis??null,error:r.analysisError??null});
 const final=r.matches[73];return res.json({champion:r.champion,championName:teamCatalog[r.champion]?.name??null,championLogo:teamMetadata()[r.champion]?.logo??null,runnerUp:final?.teams.find(k=>k!==r.champion)??null,winningMargin:final?.winningMargin??null,finalMatchId:final?.id??null,standings:standings(r),leaders:leaders(r),matches:publicState(r).matches});
});
function optionalAnalysis(r){if(!process.env.GEMINI_EVALUATION_API_KEY||r.analysisPending||r.tournamentAnalysis)return;r.analysisPending=true;changed(r);analyzeTournament(r).then(x=>{r.tournamentAnalysis=x;}).catch(()=>{r.analysisError='Analysis unavailable';}).finally(()=>{r.analysisPending=false;changed(r);});}
function runTournament(r,limit){
 const snapshot={seed:r.seed,phase:r.phase,matches:r.matches,teams:Object.fromEntries(keys.map(k=>[k,{xi:r.teams[k].xi,bowlingPlan:r.teams[k].bowlingPlan}]))};
 let worker;try{worker=new Worker(new URL('./workers/simulation-worker.mjs',import.meta.url),{workerData:{room:snapshot,limit}});}catch(e){r.simulationPending=false;r.simulationError=e.message;changed(r);return;}
 activeWorkers.set(r.code,worker);let settled=false;
 const finishJob=(error)=>{if(settled)return;settled=true;activeWorkers.delete(r.code);r.simulationPending=false;if(error)r.simulationError=error;event(r,'match',`${r.matches.length} matches completed`);changed(r);if(r.phase==='finished')optionalAnalysis(r);void worker.terminate();};
 worker.on('message',m=>{if(settled)return;if(m.error)return finishJob(m.error);if(m.done)return finishJob();if(m.match){if(m.match.id!==r.matches.length)return finishJob('Unexpected match sequence');r.matches.push(m.match);if(m.match.id===73){r.champion=m.match.winner;r.phase='finished';}changed(r);}});
 worker.on('error',()=>finishJob('Simulation worker failed'));worker.on('exit',code=>{if(!settled)finishJob(code?'Simulation worker exited':'Simulation worker ended unexpectedly');});
}

// SERVER ROOT PAGE

app.get('/', (req, res) => {
    let file = resolve(
        here,
        '../frontend/index.html'
    );

    if (existsSync(file)) {
        res.sendFile(file);
    } else {
        res.send(
            'IPL Arena API online. Deploy frontend/index.html separately.'
        );
    }
});

// EXPRESS ERROR HANDLER

app.use((err, req, res, next) => {
    console.error(err.message);

    if (!res.headersSent) {
        res.status(400).send(
            'Invalid request'
        );
    }
});

// WEBSOCKET UPGRADE

server.on('upgrade', (req, socket, head) => {
    let match = /^\/ws\/([A-Fa-f0-9]{6})$/
        .exec(req.url || '');

    if (!match || !originOK(req)) {
        socket.write(
            'HTTP/1.1 403 Forbidden\r\n\r\n'
        );

        socket.destroy();

        return;
    }

    wss.handleUpgrade(
        req,
        socket,
        head,

        ws => wss.emit(
            'connection',
            ws,
            match[1].toUpperCase()
        )
    );
});

// MULTIPLAYER ROOM HANDLER

wss.on('connection', (ws, code) => {
    let r = rooms.get(code);

    let k = null;
    let con = null;
    let last = 0;
    let burst = 0;

    if (!r) {
        ws.close(4004);
        return;
    }

    let authTimer = setTimeout(
        () => ws.close(4003),
        5000
    );

    ws.isAlive = true;

    ws.on('pong', () => {
        ws.isAlive = true;
    });

    ws.on('error', () => {});

    ws.on('message', raw => {
        try {
            let d = JSON.parse(raw.toString());

            // Authenticate the browser session.

            if (!k) {
                k = identity(
                    r,
                    d.token,
                    d.device
                );

                if (!k) {
                    ws.close(4003);
                    return;
                }

                clearTimeout(authTimer);

                con = sockets.get(code) || new Map();

                sockets.set(code, con);

                let old = con.get(k);

                con.set(k, ws);

                if (old && old !== ws) {
                    voiceDisconnect({r,con,send,k});
                    old.close(
                        4001,
                        'Replaced by same session'
                    );
                }

                broadcast(r);

                return;
            }

            if (con.get(k) !== ws) return;

            if (VOICE_ACTIONS.has(d.action)) {
                if (!voiceRateOK(ws)) throw Error('Voice signaling rate limit');
                voiceAction({d,k,host:k===r.host,r,con,send});
                if(d.action==='voice_enabled') changed(r);
                return;
            }
            let now = clock();

            if (now - last > 1) {
                last = now;
                burst = 0;
            }

            if (++burst > 15) {
                throw Error('Too many actions');
            }

            let t = r.teams[k];
            let host = k === r.host;

            let a = d.action;
            if(d.actionId!==undefined){if(typeof d.actionId!=='string'||d.actionId.length>100)throw Error('Invalid action ID');r.actionIds ||= {};r.actionIds[k] ||= [];if(r.actionIds[k].includes(d.actionId))throw Error('Duplicate action');}


            // READY STATUS

            if (
                a === 'ready' &&
                r.phase === 'lobby'
            ) {
                t.ready = !t.ready;

                event(
                    r,
                    'ready',
                    k + ' updated readiness'
                );
            }

            // START AUCTION

            else if (
                a === 'start' &&
                host &&
                r.phase === 'lobby'
            ) {
                let humans = keys
                    .map(k => r.teams[k])
                    .filter(t => t.owner);

                if (
                    humans.length < (r.demo ? 1 : 2) ||
                    !humans.every(t => t.ready) || keys.some(x=>r.teams[x].owner&&con.get(x)?.readyState!==WebSocket.OPEN)
                ) {
                    throw Error(
                        'All humans must be ready; at least two in multiplayer'
                    );
                }

                r.geminiRequired=keys.some(x=>!r.teams[x].owner);
                start(r, now);
            }

            else if(a==='retry_strategy'&&host&&r.phase==='auction'&&r.geminiRequired){retryStrategy(r);}

            // SELECTABLE TIMER: 3 OR 5 SECONDS

            else if (a === 'timer') {
                setBidWindow(
                    r,
                    k,
                    d.seconds,
                    now
                );
            }

            else if(a==='skip' && r.phase==='auction' && r.current && !r.paused){
                if(d.lot!==r.lot||now>=r.deadline)throw Error('Stale skip vote');r.skipVotes ||= []; if(r.skipVotes.includes(k))r.skipVotes=r.skipVotes.filter(x=>x!==k);else r.skipVotes.push(k);
                event(r,'skip',k+' updated skip vote');
                const humans=keys.filter(x=>con.get(x)?.readyState===WebSocket.OPEN);
                if(humans.length&&humans.every(x=>r.skipVotes.includes(x)))sell(r,now);
            }
            // PLACE BID

            else if (a === 'bid') {
                if(d.lot!==undefined&&d.lot!==r.lot)throw Error('Stale lot');
                if (
                    !Number.isInteger(d.amount) ||
                    !Number.isInteger(d.player) ||
                    !Number.isInteger(d.version)
                ) {
                    throw Error('Invalid bid');
                }

                bid(
                    r,
                    k,
                    d.amount,
                    now,
                    d.player,
                    d.version
                );
            }

            // PAUSE / RESUME

            else if (
                a === 'pause' &&
                host &&
                r.phase === 'auction'
            ) {
                if (r.paused) {
                    r.deadline =
                        now + Math.max(0.2, r.remain);

                    r.bot_at = now + 0.3;
                } else {
                    r.remain = Math.max(
                        0.1,
                        r.deadline - now
                    );
                }

                r.paused = !r.paused;

                event(
                    r,
                    'pause',
                    'Auction ' +
                    (r.paused ? 'paused' : 'resumed')
                );
            }

            // NOMINATE UNSOLD PLAYER

            else if (
                a === 'nominate' &&
                r.phase === 'auction'
            ) {
                let i = Number(d.player);

                if (
                    !r.unsold.includes(i) ||
                    r.sold[i]
                ) {
                    throw Error(
                        'Only unsold players can be nominated'
                    );
                }

                if(r.round&&r.geminiRequired)throw Error('Accelerated queue is locked while Gemini plans are active');
                if (
                    r.round &&
                    r.queue.slice(r.cursor).includes(i)
                ) {
                    r.queue.splice(
                        r.queue.indexOf(i),
                        1
                    );

                    r.queue.splice(
                        r.cursor,
                        0,
                        i
                    );
                } else if (
                    !r.nominations.includes(i)
                ) {
                    r.nominations.push(i);
                }

                event(
                    r,
                    'nominate',
                    k + ' nominated ' + P[i].name
                );
            }

            // FINISH SOLO DEMO

            else if (
                a === 'demo_finish' &&
                host &&
                r.demo &&
                r.phase === 'auction'
            ) {
                if (r.current && r.highest) {
                    sell(r, now);
                }

                finish(r);
            }

            // SAVE PLAYING XI

            else if (
                a === 'xi' &&
                r.phase === 'selection'
            ) {
                let ids = d.xi;

                if (
                    !xiValid(ids, t.squad) ||

                    !ids.includes(d.keeper) ||

                    P[d.keeper].role !== 'WK' ||

                    !ids.includes(d.captain) ||

                    (
                        d.impact != null &&
                        (
                            !t.squad.includes(d.impact) ||
                            ids.includes(d.impact)
                        )
                    )
                ) {
                    throw Error(
                        'Invalid XI, captain, keeper or impact nomination'
                    );
                }

                if(d.bowlingPlan!=null && (!Array.isArray(d.bowlingPlan)||d.bowlingPlan.length!==20||d.bowlingPlan.some((id,i)=>!ids.includes(id)||!["BOWL","AR"].includes(P[id].role)||id===d.bowlingPlan[i-1]||d.bowlingPlan.filter(x=>x===id).length>4)))throw Error("Invalid bowling plan");
                Object.assign(t, {
                    bowlingPlan:d.bowlingPlan??null,
                    xi: ids,
                    captain: d.captain,
                    keeper: d.keeper,
                    impact: d.impact ?? null
                });

                event(
                    r,
                    'xi',
                    k + ' saved playing XI'
                );
            }

            // AUTO-SELECT PLAYING XI

            else if (
                a === 'auto_xi' &&
                r.phase === 'selection'
            ) {
                if(coverage.loaded){try{optimize(t,t.squad.filter(hasHistory));}catch{optimize(t);}}else optimize(t);t.bowlingPlan=null;

                event(
                    r,
                    'xi',
                    k + ' optimized XI'
                );
            }

            // SIMULATE TOURNAMENT

            else if (
                a === 'sim' &&
                host &&
                ['selection', 'tournament']
                    .includes(r.phase)
            ) {
                if (
                    !keys.every(x =>
                        valid(r.teams[x].squad) &&
                        xiValid(
                            r.teams[x].xi,
                            r.teams[x].squad
                        )
                    )
                ) {
                    throw Error('Invalid squad or XI');
                }

                if(r.simulationPending)throw Error('Simulation pending');if(!coverage.loaded)throw Error('Historical JSON missing');const missing=keys.flatMap(k=>r.teams[k].xi.filter(id=>!hasHistory(id)).map(id=>k+': '+P[id].name));if(missing.length)throw Error('Missing batting data: '+missing.join(', ')+'; select covered XI or add historical data');
                if(activeWorkers.size>=1)throw Error('Simulation worker busy; retry shortly');
                if(!['next','league','all'].includes(d.mode))throw Error('Invalid simulation mode');
                r.phase = 'tournament';

                let limit =
                    d.mode === 'all'
                        ? 74
                        : d.mode === 'league'
                            ? 70
                            : r.matches.length + 1;

                r.simulationPending=true;delete r.simulationError;
                runTournament(r,Math.min(74,limit));

            }

            else {
                throw Error('Action unavailable');
            }

            if(d.actionId!==undefined){r.actionIds[k].push(d.actionId);r.actionIds[k]=r.actionIds[k].slice(-200);}
            changed(r);

        } catch (e) {
            send(ws, {
                type: 'error',
                message:
                    e.message || 'Invalid action'
            });
        }
    });

    // Preserve ownership after disconnection.

    ws.on('close', () => {
        clearTimeout(authTimer);

        if (
            k &&
            con?.get(k) === ws
        ) {
            con.delete(k);
            voiceDisconnect({r,con,send,k});
            const connected=keys.filter(x=>con.get(x)?.readyState===WebSocket.OPEN);
            if(r.phase==='auction'&&r.current&&!r.paused&&connected.length&&connected.every(x=>r.skipVotes?.includes(x))){sell(r,clock());changed(r);}else broadcast(r);
        }
    });
});

// CONNECTION HEARTBEAT

setInterval(() => {
    for (let ws of wss.clients) {
        if (!ws.isAlive) {
            ws.terminate();
        } else {
            ws.isAlive = false;
            ws.ping();
        }
    }

    for (let [k, v] of rate) {
        if (Date.now() - v.start > 120000) {
            rate.delete(k);
        }
    }
}, 20000).unref();

// MAIN AUCTION PROCESSING LOOP

setInterval(() => {
    for (let r of rooms.values()) {
        try {
            schedule(r,changed,undefined,notifyGemini);
            if (tick(r)) {
                changed(r);
                schedule(r,changed,undefined,notifyGemini);
            }
        } catch (e) {
            console.error(
                'Room tick',
                r.code,
                e
            );

            r.paused = true;

            event(
                r,
                'error',
                'Auction paused after a server error'
            );

            changed(r);
        }
    }
}, 80).unref();

// START SERVER

server.listen(
    Number(process.env.PORT || 8080),

    '0.0.0.0',

    () => console.log(
        'IPL Arena Express server listening'
    )
);
