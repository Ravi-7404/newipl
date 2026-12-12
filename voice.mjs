
import { createHmac, randomBytes } from 'node:crypto';

export const VOICE_ACTIONS = new Set([
    'voice_join',
    'voice_leave',
    'voice_state',
    'voice_signal',
    'voice_block',
    'voice_enabled',
    'voice_config',
    'voice_reconnect'
]);

const connected = con =>
    [...con.entries()].filter(
        ([, s]) => s.readyState === 1
    );

const joined = con =>
    connected(con).filter(
        ([, s]) => s.voice?.joined
    );

const blocked = (a, b, k, id) =>
    !!(
        a.voiceBlocked?.has(id) ||
        b.voiceBlocked?.has(k)
    );

// WEBRTC STUN AND TURN CONFIGURATION

export function voiceConfig(
    k,
    room,
    env = process.env,
    now = Date.now()
) {
    const iceServers = [
        {
            urls: 'stun:stun.l.google.com:19302'
        }
    ];

    const urls = (env.VOICE_TURN_URLS || '')
        .split(',')
        .map(s => s.trim())
        .filter(s => /^turns?:[^\s]+$/i.test(s));

    const secret = env.VOICE_TURN_SECRET;

    if (urls.length && secret) {
        const ttl = Math.min(
            86400,
            Math.max(
                600,
                Number(env.VOICE_TURN_TTL) || 14400
            )
        );

        const username =
            `${Math.floor(now / 1000) + ttl}:${room}-${k}`;

        iceServers.push({
            urls,
            username,

            credential: createHmac('sha1', secret)
                .update(username)
                .digest('base64')
        });
    }

    return {
        type: 'voice_config',
        iceServers,
        relayAvailable: iceServers.length > 1
    };
}

// SYNCHRONIZE VOICE PARTICIPANTS

export function syncVoice({ r, con, send }) {
    for (const [k, ws] of connected(con)) {
        const peers = Object.fromEntries(
            joined(con).map(([id, s]) => [
                id,
                {
                    mic: s.voice.mic,
                    speaker: s.voice.speaker,
                    session: s.voice.session,

                    available:
                        !blocked(ws, s, k, id),

                    blocked:
                        !!ws.voiceBlocked?.has(id)
                }
            ])
        );

        send(ws, {
            type: 'voice_roster',
            enabled: r.voiceEnabled !== false,
            peers
        });
    }
}

// DISCONNECT PARTICIPANT

export function voiceDisconnect({
    r,
    con,
    send,
    k
}) {
    for (const [, s] of connected(con)) {
        send(s, {
            type: 'voice_peer_left',
            team: k
        });
    }

    syncVoice({ r, con, send });
}

// PROCESS VOICE ACTIONS

export function voiceAction({
    d,
    k,
    host,
    r,
    con,
    send
}) {
    const a = d.action;

    if (!VOICE_ACTIONS.has(a)) {
        return false;
    }

    const ws = con.get(k);

    if (!ws || ws.readyState !== 1) {
        throw Error('Not connected');
    }

    const sync = () =>
        syncVoice({ r, con, send });

    // HOST ENABLE OR DISABLE VOICE

    if (a === 'voice_enabled') {
        if (
            !host ||
            typeof d.enabled !== 'boolean'
        ) {
            throw Error('Host permission required');
        }

        r.voiceEnabled = d.enabled;

        if (!d.enabled) {
            for (const [, s] of connected(con)) {
                s.voice = null;
            }
        }

        sync();

        return true;
    }

    // LEAVE VOICE CHAT

    if (a === 'voice_leave') {
        ws.voice = null;

        voiceDisconnect({
            r,
            con,
            send,
            k
        });

        return true;
    }

    if (r.voiceEnabled === false) {
        throw Error('Voice disabled by host');
    }

    // JOIN VOICE CHAT

    if (a === 'voice_join') {
        if (!ws.voice?.joined) {
            ws.voiceBlocked ??= new Set();

            ws.voice = {
                joined: true,
                mic: false,
                speaker: false,

                session: randomBytes(12)
                    .toString('hex'),

                blocked: ws.voiceBlocked
            };
        }

        send(
            ws,
            voiceConfig(k, r.code || 'room')
        );

        sync();

        return true;
    }

    if (!ws.voice?.joined) {
        throw Error('Join voice first');
    }

    // REQUEST ICE CONFIGURATION

    if (a === 'voice_config') {
        send(
            ws,
            voiceConfig(k, r.code || 'room')
        );

        return true;
    }

    // RECONNECT VOICE

    if (a === 'voice_reconnect') {
        ws.voice = {
            joined: true,
            mic: false,
            speaker: false,

            session: randomBytes(12)
                .toString('hex'),

            blocked: ws.voiceBlocked
        };

        send(
            ws,
            voiceConfig(k, r.code || 'room')
        );

        voiceDisconnect({
            r,
            con,
            send,
            k
        });

        return true;
    }

    // MICROPHONE AND SPEAKER TOGGLES

    if (a === 'voice_state') {
        if (
            typeof d.mic !== 'boolean' ||
            typeof d.speaker !== 'boolean'
        ) {
            throw Error('Invalid voice state');
        }

        ws.voice.mic = d.mic;
        ws.voice.speaker = d.speaker;

        sync();

        return true;
    }

    // VALIDATE TARGET PARTICIPANT

    const target = con.get(d.to);

    if (
        d.to === k ||
        !target ||
        target.readyState !== 1 ||
        !target.voice?.joined
    ) {
        throw Error('Voice peer unavailable');
    }

    // BLOCK OR UNBLOCK PARTICIPANT

    if (a === 'voice_block') {
        if (typeof d.blocked !== 'boolean') {
            throw Error('Invalid block');
        }

        if (d.blocked) {
            ws.voiceBlocked.add(d.to);

            send(ws, {
                type: 'voice_peer_left',
                team: d.to
            });

            send(target, {
                type: 'voice_peer_left',
                team: k
            });
        } else {
            ws.voiceBlocked.delete(d.to);
        }

        sync();

        return true;
    }

    if (blocked(ws, target, k, d.to)) {
        throw Error('Voice peer unavailable');
    }

    // PREVENT STALE WEBRTC SIGNALING

    if (
        d.session !== undefined &&
        d.session !== target.voice.session
    ) {
        throw Error('Voice session changed');
    }

    const signal = d.signal;

    if (
        !signal ||
        !['offer', 'answer', 'candidate']
            .includes(signal.type)
    ) {
        throw Error('Invalid signal');
    }

    let safe;

    // ICE CANDIDATE VALIDATION

    if (signal.type === 'candidate') {
        if (
            typeof signal.candidate !== 'string' ||
            signal.candidate.length > 4096 ||

            !(
                signal.sdpMid == null ||
                (
                    typeof signal.sdpMid === 'string' &&
                    signal.sdpMid.length <= 128
                )
            ) ||

            !(
                signal.sdpMLineIndex == null ||
                (
                    Number.isInteger(
                        signal.sdpMLineIndex
                    ) &&
                    signal.sdpMLineIndex >= 0 &&
                    signal.sdpMLineIndex < 128
                )
            )
        ) {
            throw Error('Invalid candidate');
        }

        safe = {
            type: 'candidate',
            candidate: signal.candidate,
            sdpMid: signal.sdpMid ?? null,

            sdpMLineIndex:
                signal.sdpMLineIndex ?? null
        };

        if (
            typeof signal.usernameFragment ===
                'string' &&
            signal.usernameFragment.length <= 256
        ) {
            safe.usernameFragment =
                signal.usernameFragment;
        }
    }

    // SDP OFFER AND ANSWER VALIDATION

    else {
        if (
            typeof signal.sdp !== 'string' ||
            signal.sdp.length > 48000 ||
            !/^v=0\r?$/m.test(signal.sdp)
        ) {
            throw Error('Invalid SDP');
        }

        const media = [
            ...signal.sdp.matchAll(
                /^m=([^\s]+)/gm
            )
        ].map(x => x[1]);

        // Only audio is permitted.

        if (
            !media.length ||
            media.some(x => x !== 'audio')
        ) {
            throw Error('Audio only');
        }

        safe = {
            type: signal.type,
            sdp: signal.sdp
        };
    }

    // FORWARD SIGNAL TO AUTHORIZED PEER

    send(target, {
        type: 'voice_signal',
        from: k,
        session: ws.voice.session,
        signal: safe
    });

    return true;
}

// INDEPENDENT VOICE RATE LIMITING

export function voiceRateOK(
    ws,
    now = Date.now()
) {
    const b = ws.voiceRate ??= {
        tokens: 160,
        at: now
    };

    b.tokens = Math.min(
        160,
        b.tokens +
        Math.max(0, now - b.at) * 0.04
    );

    b.at = now;

    if (b.tokens < 1) {
        return false;
    }

    b.tokens--;

    return true;
}
