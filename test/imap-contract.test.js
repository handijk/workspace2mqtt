/**
 * The mail feed on the real imapflow, against an IMAP server scripted on a local socket. The
 * other mail tests run on a fake client; a fake answers the way its author read the library.
 * Here the library itself answers: false instead of an error for a refused command, nothing for
 * a fetch on a closed connection, and "later" at the login flagged like a refused login.
 */

import {test} from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import {ImapFlow} from 'imapflow';
import {MailFeed, isAuthError} from '../lib/mail.js';
import {MemoryStore} from '../lib/store.js';

const raw = (uid) =>
    [
        'From: Someone <someone@example.com>',
        'To: rikkie@handijk.nl',
        `Subject: new ${uid}`,
        `Message-ID: <${uid}@example.com>`,
        'Content-Type: text/plain',
        '',
        `Body ${uid}`,
    ].join('\r\n');

/**
 * An inbox over IMAP4rev1, as far as the feed's commands go. `fail` says what it refuses:
 * `login` ('refuse' | 'later' | 'drop'), `store` and `search` (the text of a NO), `dropAfter` (the
 * uid after whose fetch the connection is cut), `gone` (a uid that is listed and cannot be fetched).
 */
async function imapServer(uids) {
    const s = {fail: {}, uids: [...uids], sockets: new Set()};
    const answer = (verb, tag, socket) => {
        const ok = (text = 'done') => `${tag} OK ${text}\r\n`;
        if (verb.startsWith('CAPABILITY')) return `* CAPABILITY IMAP4rev1\r\n${ok()}`;
        if (verb.startsWith('LOGIN')) {
            if (s.fail.login === 'refuse') return `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`;
            if (s.fail.login === 'later') return `${tag} NO [UNAVAILABLE] Temporary System Error\r\n`;
            if (s.fail.login === 'drop') return socket.destroy();
            return ok('[CAPABILITY IMAP4rev1] logged in');
        }
        if (verb.startsWith('SELECT')) {
            return `* ${s.uids.length} EXISTS\r\n* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT ${s.uids.at(-1) + 1}] ok\r\n${ok('[READ-WRITE] selected')}`;
        }
        if (verb.startsWith('UID STORE')) return s.fail.store ? `${tag} NO ${s.fail.store}\r\n` : ok();
        if (verb.startsWith('UID SEARCH'))
            return s.fail.search ? `${tag} NO ${s.fail.search}\r\n` : `* SEARCH\r\n${ok()}`;
        const range = verb.match(/^UID FETCH (\d+):\* UID$/);
        if (range) {
            // `n:*` always lists the newest message, also when its uid is below n.
            const listed = s.uids.filter((uid) => uid >= Number(range[1]));
            const rows = (listed.length > 0 ? listed : [s.uids.at(-1)]).map(
                (uid) => `* ${s.uids.indexOf(uid) + 1} FETCH (UID ${uid})\r\n`,
            );
            return rows.join('') + ok();
        }
        const one = verb.match(/^UID FETCH (\d+) \(/);
        if (one) {
            const uid = Number(one[1]);
            if (s.fail.gone === uid || !s.uids.includes(uid)) return ok();
            const body = raw(uid);
            socket.write(
                `* ${s.uids.indexOf(uid) + 1} FETCH (UID ${uid} BODY[] {${Buffer.byteLength(body)}}\r\n${body})\r\n${ok()}`,
            );
            if (s.fail.dropAfter === uid) socket.destroy();
            return undefined;
        }
        if (verb.startsWith('LOGOUT')) return `* BYE\r\n${ok()}`;
        return ok();
    };
    const server = net.createServer((socket) => {
        s.sockets.add(socket);
        socket.on('error', () => undefined); // expected: the client's end of a cut connection
        socket.on('close', () => s.sockets.delete(socket));
        socket.write('* OK ready\r\n');
        let buffer = '';
        socket.on('data', (chunk) => {
            buffer += chunk;
            for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
                const [tag, ...words] = buffer.slice(0, end).split(' ');
                buffer = buffer.slice(end + 2);
                const out = answer(words.join(' ').toUpperCase(), tag, socket);
                if (typeof out === 'string' && !socket.destroyed) socket.write(out);
            }
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    s.port = server.address().port;
    s.close = () => {
        for (const socket of s.sockets) socket.destroy();
        server.close();
    };
    return s;
}

/** A feed with the real client on that server, and what it emitted and said. */
function setup(server, store = new MemoryStore()) {
    const t = {store, messages: [], summaries: [], states: [], failed: [], said: []};
    const say = (level) => (line) => t.said.push(`${level}: ${line}`);
    t.feed = new MailFeed({
        address: 'rikkie@handijk.nl',
        store,
        log: {info() {}, debug() {}, warn: say('warn'), error: say('error')},
        createClient: (logger) =>
            new ImapFlow({
                host: '127.0.0.1',
                port: server.port,
                secure: false,
                auth: {user: 'rikkie@handijk.nl', pass: 'not a password'},
                logger,
                disableAutoIdle: true,
            }),
    });
    t.feed.on('message', (m) => t.messages.push(m.subject));
    t.feed.on('inbox', (s) => t.summaries.push(s));
    t.feed.on('online', () => t.states.push('online'));
    t.feed.on('offline', (why) => t.states.push(`offline: ${why}`));
    t.feed.on('auth-failed', (why) => t.failed.push(why));
    return t;
}

test('imapflow: a login the server refuses stops the feed; "later" and a connection cut in the login are retried', async () => {
    const server = await imapServer([1]);
    try {
        server.fail.login = 'refuse';
        const refused = setup(server);
        const err = await refused.feed.connect().catch((e) => e);
        assert.equal(isAuthError(err), true);
        assert.deepEqual(refused.failed, ['Invalid credentials (Failure)']);
        assert.deepEqual(refused.states, ['offline: login rejected: Invalid credentials (Failure)']);
        assert.equal(refused.feed.timers.size, 0, 'no retry');
        await refused.feed.stop();

        for (const login of ['later', 'drop']) {
            server.fail.login = login;
            const t = setup(server);
            const again = await t.feed.connect().catch((e) => e);
            assert.equal(isAuthError(again), false, login);
            assert.deepEqual(t.failed, [], login);
            assert.equal(t.states.length, 1, login);
            assert.doesNotMatch(t.states[0], /login rejected/, login);
            assert.equal(t.feed.timers.size, 1, `${login}: a retry is planned`);
            await t.feed.stop();
        }
    } finally {
        server.close();
    }
});

test('imapflow: a connection cut between two fetches of a catch-up leaves the unread mail before the cursor, and the reconnect brings it', async () => {
    const server = await imapServer([1, 2, 3, 4]);
    const t = setup(server, new MemoryStore({'mail-cursor': {uid_validity: '7', last_uid: 1}}));
    // The fetch of uid 3 is asked of the library once it knows the connection is gone: the case in
    // which it answers nothing instead of throwing.
    const createClient = t.feed.createClient;
    t.feed.createClient = (logger) => {
        const c = createClient(logger);
        const fetchOne = c.fetchOne.bind(c);
        c.fetchOne = async (uid, ...rest) => {
            if (uid === '3' && server.fail.dropAfter)
                while (c.usable) await new Promise((resolve) => setTimeout(resolve, 5));
            return fetchOne(uid, ...rest);
        };
        return c;
    };
    try {
        server.fail.dropAfter = 2;
        await t.feed.connect();
        assert.deepEqual(t.messages, ['new 2']);
        assert.equal(t.store.get('mail-cursor').last_uid, 2, 'not moved past mail that was never read');
        assert.deepEqual(t.states, ['offline: connection dropped']);
        assert.ok(
            t.said.includes(
                'warn: mail check cut short by the connection: the connection dropped before uid 3 was read',
            ),
        );

        server.fail.dropAfter = null;
        await t.feed.connect();
        assert.deepEqual(t.messages, ['new 2', 'new 3', 'new 4']);
        assert.equal(t.store.get('mail-cursor').last_uid, 4);
        assert.equal(t.states.at(-1), 'online');
    } finally {
        await t.feed.stop();
        server.close();
    }
});

test('imapflow: a refused SEARCH and a refused STORE are failures with what the server said; a message that is gone is skipped', async () => {
    const server = await imapServer([1, 2, 3]);
    const t = setup(server, new MemoryStore({'mail-cursor': {uid_validity: '7', last_uid: 1}}));
    try {
        server.fail.gone = 2;
        server.fail.search = 'SEARCH not possible now';
        await t.feed.connect();
        assert.deepEqual(t.messages, ['new 3']);
        assert.ok(t.said.includes('warn: uid 2 left the inbox before it could be read, skipped'));
        assert.deepEqual(t.summaries, [], 'no summary with a made-up count');
        assert.deepEqual(t.states, [
            'offline: the mail check failed: the search for unread mail failed: SEARCH not possible now',
        ]);

        server.fail.search = null;
        assert.equal(await t.feed.checkNew(), true);
        assert.equal(t.summaries.at(-1).unread, 0);
        assert.equal(t.states.at(-1), 'online');

        server.fail.store = '[NOPERM] Mailbox is read-only';
        await assert.rejects(
            t.feed.markSeen([3]),
            /^Error: the mailbox did not take the read mark for uid 3: Mailbox is read-only$/,
        );
        server.fail.store = null;
        assert.deepEqual(await t.feed.markSeen([3]), [3]);
    } finally {
        await t.feed.stop();
        server.close();
    }
});
