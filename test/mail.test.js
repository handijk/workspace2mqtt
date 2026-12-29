import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';

import {ImapFlow} from 'imapflow';
import {MailFeed, isAuthError} from '../lib/mail.js';
import {MemoryStore} from '../lib/store.js';

const log = {info() {}, warn() {}, debug() {}, error() {}};

const raw = (uid, subject) =>
    Buffer.from(
        [
            'From: Someone <someone@example.com>',
            'To: rikkie@handijk.nl',
            `Subject: ${subject}`,
            `Message-ID: <${uid}@example.com>`,
            'Content-Type: text/plain',
            '',
            `Body ${uid}`,
        ].join('\r\n'),
    );

/**
 * An inbox as imapflow 2.2 shows it, as far as the feed uses it, with the answers the library
 * gives where it does not throw (the test at the end of this file asks the library itself):
 * `fetchOne` → false for a message that is gone, undefined without a mailbox; `search` → false
 * for a refused SEARCH, undefined without a mailbox; `messageFlagsAdd` / `Remove` → true, or
 * false for a refused STORE with the reason only to the logger; `fetch` → nothing without a
 * mailbox. A closed connection has `usable` and `mailbox` false.
 */
class FakeImap extends EventEmitter {
    constructor(box, {reject = null, logger = null} = {}) {
        super();
        this.box = box;
        this.reject = reject;
        this.logger = logger;
        this.usable = false;
        this.mailbox = false;
        /** Per test: what the server refuses or breaks. */
        this.fail = {};
    }
    async connect() {
        if (this.reject) throw this.reject;
        this.usable = true;
    }
    async mailboxOpen() {
        const box = this.box;
        this.mailbox = {
            uidValidity: box.validity ?? 7n,
            get uidNext() {
                return box.next();
            },
            exists: box.messages.length,
        };
        return this.mailbox;
    }
    /** The server went away: what `close()` leaves behind in the library, and its event. */
    drop() {
        this.usable = false;
        this.mailbox = false;
        this.emit('close');
    }
    async *fetch(range, query) {
        if (!this.mailbox) return;
        const [lo, hi] = range.split(':');
        const msgs = this.box.messages;
        const from = query.envelope ? msgs.length - (msgs.length - Number(lo) + 1) : null;
        const list = query.envelope ? msgs.slice(Math.max(0, from)) : msgs.filter((m) => m.uid >= Number(lo));
        const out = list.length ? list : hi === '*' && msgs.length ? [msgs.at(-1)] : [];
        for (const m of out)
            yield {
                uid: m.uid,
                envelope: {from: [{address: 'someone@example.com'}], subject: m.subject, date: new Date(0)},
                flags: new Set(m.seen ? ['\\Seen'] : []),
            };
    }
    async fetchOne(uid) {
        if (!this.mailbox) return undefined;
        await this.fail.fetchOne?.(Number(uid));
        if (!this.mailbox) return undefined;
        const m = this.box.messages.find((x) => x.uid === Number(uid));
        if (!m) return false;
        return {source: m.source ?? raw(m.uid, m.subject), emailId: String(1000 + m.uid), threadId: '1'};
    }
    refused(command) {
        const err = Object.assign(new Error('Command failed'), {
            responseStatus: 'NO',
            responseText: this.fail[command],
        });
        this.logger?.warn({err, cid: 'fake'});
        return false;
    }
    async search() {
        if (!this.mailbox) return undefined;
        if (this.fail.search) return this.refused('search');
        return this.box.messages.filter((m) => !m.seen).map((m) => m.uid);
    }
    async messageFlagsAdd(uids) {
        if (this.fail.store) return this.refused('store');
        for (const u of uids.split(',')) this.box.messages.find((m) => m.uid === Number(u)).seen = true;
        return true;
    }
    async messageFlagsRemove(uids) {
        if (this.fail.store) return this.refused('store');
        for (const u of uids.split(',')) this.box.messages.find((m) => m.uid === Number(u)).seen = false;
        return true;
    }
    async logout() {}
    close() {}
}

function inbox(n) {
    const box = {messages: [], next: () => (box.messages.at(-1)?.uid ?? 0) + 1};
    for (let i = 1; i <= n; i++) box.messages.push({uid: i, subject: `old ${i}`, seen: true});
    return box;
}

const arrive = (box, client, ...uids) => {
    for (const uid of uids) box.messages.push({uid, subject: `new ${uid}`, seen: false});
    if (client.mailbox) client.mailbox.exists = box.messages.length;
};

/** A feed on a fake inbox, with what it emitted and said. */
function setup({box = inbox(3), store = new MemoryStore()} = {}) {
    const t = {box, store, clients: [], messages: [], summaries: [], states: [], said: {warn: [], error: []}};
    t.feed = new MailFeed({
        address: 'rikkie@handijk.nl',
        store,
        log: {...log, warn: (m) => t.said.warn.push(m), error: (m) => t.said.error.push(m)},
        createClient: (logger) => {
            const c = new FakeImap(box, {logger});
            t.clients.push(c);
            return c;
        },
    });
    t.feed.on('message', (m) => t.messages.push(m.uid));
    t.feed.on('inbox', (s) => t.summaries.push(s));
    t.feed.on('online', () => t.states.push('online'));
    t.feed.on('offline', (why) => t.states.push(`offline: ${why}`));
    Object.defineProperty(t, 'client', {get: () => t.clients.at(-1)});
    return t;
}

/** A store whose writes can be made to fail, as a full or read-only data directory does. */
function fragileStore(initial) {
    const store = new MemoryStore(initial);
    const set = store.set.bind(store);
    store.refuse = null;
    store.set = (key, value) => {
        if (store.refuse) throw new Error(store.refuse);
        set(key, value);
    };
    return store;
}

test('the first connect starts at the end; new mail is emitted once, oldest first; the cursor survives', async () => {
    const box = inbox(3);
    const store = new MemoryStore();
    let client;
    const feed = new MailFeed({
        address: 'rikkie@handijk.nl',
        store,
        log,
        createClient: () => (client = new FakeImap(box)),
    });
    const messages = [];
    const summaries = [];
    feed.on('message', (m) => messages.push(m));
    feed.on('inbox', (s) => summaries.push(s));
    await feed.connect();
    assert.deepEqual(messages, [], 'history is not replayed');
    assert.deepEqual(store.get('mail-cursor'), {uid_validity: '7', last_uid: 3});
    assert.equal(summaries.at(-1).total, 3);
    assert.equal(feed.online, true);

    arrive(box, client, 4, 5);
    assert.equal(await feed.checkNew(), true);
    assert.deepEqual(
        messages.map((m) => [m.uid, m.subject, m.gmail_id]),
        [
            [4, 'new 4', (1004).toString(16)],
            [5, 'new 5', (1005).toString(16)],
        ],
    );
    assert.equal(store.get('mail-cursor').last_uid, 5);
    assert.equal(summaries.at(-1).unread, 2);

    await feed.checkNew();
    assert.equal(messages.length, 2, 'nothing twice');

    await feed.markSeen([4, 5]);
    assert.equal(summaries.at(-1).unread, 0);
    await feed.stop();
    assert.equal(await feed.checkNew(), false, 'no connection: nothing was checked');

    // A restart with the stored cursor: mail that came in meanwhile is emitted.
    box.messages.push({uid: 6, subject: 'while down', seen: false});
    const again = new MailFeed({address: 'rikkie@handijk.nl', store, log, createClient: () => new FakeImap(box)});
    const later = [];
    again.on('message', (m) => later.push(m.subject));
    await again.connect();
    assert.deepEqual(later, ['while down']);
    await again.stop();
});

/** A login the server answered NO to, as imapflow hands it on (commands/login.js). */
const refusedLogin = () =>
    Object.assign(new Error('Command failed'), {
        authenticationFailed: true,
        responseStatus: 'NO',
        serverResponseCode: 'AUTHENTICATIONFAILED',
        responseText: 'Invalid credentials (Failure)',
    });

test('a rejected login says so, with the reason, and does not retry', async () => {
    const feed = new MailFeed({
        address: 'rikkie@handijk.nl',
        store: new MemoryStore(),
        log,
        createClient: () => new FakeImap(inbox(0), {reject: refusedLogin()}),
    });
    const failed = [];
    const states = [];
    feed.on('auth-failed', (why) => failed.push(why));
    feed.on('offline', (why) => states.push(why));
    await assert.rejects(feed.connect());
    assert.deepEqual(failed, ['Invalid credentials (Failure)']);
    assert.deepEqual(states, ['login rejected: Invalid credentials (Failure)'], 'the reason is not cut to two words');
    assert.equal(feed.timers.size, 0, 'no reconnect scheduled');
    await feed.stop();
});

test('a login the server answers with "later" is retried, and so is a connection that fails during it', async () => {
    // Both as imapflow 2.2 hands them on (test/imap-contract.test.js has the library say so).
    const later = Object.assign(refusedLogin(), {
        serverResponseCode: 'UNAVAILABLE',
        responseText: 'Temporary System Error',
    });
    const dropped = Object.assign(new Error('Unexpected close'), {code: 'ClosedAfterConnectTLS'});
    assert.equal(isAuthError(refusedLogin()), true);
    assert.equal(isAuthError(later), false);
    assert.equal(isAuthError(dropped), false);

    for (const [reject, why] of [
        [later, 'Temporary System Error'],
        [dropped, 'Unexpected close'],
    ]) {
        const feed = new MailFeed({
            address: 'rikkie@handijk.nl',
            store: new MemoryStore(),
            log,
            createClient: () => new FakeImap(inbox(0), {reject}),
        });
        const failed = [];
        const states = [];
        feed.on('auth-failed', (text) => failed.push(text));
        feed.on('offline', (text) => states.push(text));
        await assert.rejects(feed.connect());
        assert.deepEqual(failed, []);
        assert.deepEqual(states, [why]);
        assert.equal(feed.timers.size, 1, 'a reconnect is scheduled');
        await feed.stop();
    }
});

test('a message nobody can take is held: the cursor stays, the next check passes it on once', async () => {
    const box = inbox(1);
    const store = new MemoryStore();
    const warnings = [];
    let client;
    const feed = new MailFeed({
        address: 'rikkie@handijk.nl',
        store,
        log: {...log, warn: (m) => warnings.push(m)},
        createClient: () => (client = new FakeImap(box)),
    });
    let taken = true;
    feed.deliverable = () => taken;
    const messages = [];
    const summaries = [];
    feed.on('message', (m) => messages.push(m.uid));
    feed.on('inbox', (s) => summaries.push(s));
    await feed.connect();

    taken = false;
    arrive(box, client, 2, 3);
    await feed.checkNew();
    assert.deepEqual(messages, []);
    assert.equal(store.get('mail-cursor').last_uid, 1);
    assert.deepEqual(warnings, ['uid 2 held: nobody can take it now; the next check passes it on']);
    assert.equal(summaries.at(-1).unread, 2, 'the retained summary still follows the inbox');

    taken = true;
    await feed.checkNew();
    assert.deepEqual(messages, [2, 3]);
    assert.equal(store.get('mail-cursor').last_uid, 3);
    await feed.checkNew();
    assert.deepEqual(messages, [2, 3], 'nothing twice');
    await feed.stop();
});

test('a connection that drops during a catch-up: what was not read yet stays before the cursor and comes after the reconnect', async () => {
    const t = setup();
    await t.feed.connect();
    assert.deepEqual(t.states, ['online']);

    arrive(t.box, t.client, 4, 5, 6);
    const first = t.client;
    first.fail.fetchOne = (uid) => {
        if (uid === 5) first.drop();
    };
    await t.feed.checkUnattended();
    assert.deepEqual(t.messages, [4]);
    assert.equal(t.store.get('mail-cursor').last_uid, 4, 'not moved past mail that was never read');
    assert.deepEqual(t.states, ['online', 'offline: connection dropped']);
    assert.match(t.said.warn.at(-1), /cut short by the connection: the connection dropped before uid 5 was read/);

    await t.feed.connect();
    assert.deepEqual(t.messages, [4, 5, 6]);
    assert.equal(t.states.at(-1), 'online');
    await t.feed.stop();
});

test('a connection that drops after the last message, before the summary, does not read as online', async () => {
    const t = setup();
    await t.feed.connect();
    arrive(t.box, t.client, 4);
    const client = t.client;
    t.feed.once('message', () => client.drop());
    await t.feed.checkUnattended();
    assert.deepEqual(t.messages, [4]);
    assert.deepEqual(
        t.states,
        ['online', 'offline: connection dropped'],
        'a check that ended without a connection says nothing',
    );
    await t.feed.stop();
});

test('a message that left the inbox before it was read is skipped with a line; the rest comes', async () => {
    const t = setup();
    await t.feed.connect();
    arrive(t.box, t.client, 4, 5);
    t.client.fail.fetchOne = (uid) => {
        if (uid === 4) t.box.messages.splice(3, 1);
    };
    await t.feed.checkUnattended();
    assert.deepEqual(t.messages, [5]);
    assert.deepEqual(t.said.warn, ['uid 4 left the inbox before it could be read, skipped']);
    assert.equal(t.feed.online, true);
    await t.feed.stop();
});

test('a check that fails on an intact connection is said and shown; mail behind it waits; online again when it works', async () => {
    const box = inbox(3);
    box.messages.push({uid: 4, subject: 'at connect', seen: false});
    const t = setup({box, store: new MemoryStore({'mail-cursor': {uid_validity: '7', last_uid: 3}})});
    const createClient = t.feed.createClient;
    t.feed.createClient = (logger) => {
        const c = createClient(logger);
        c.fail.fetchOne = () => {
            throw new Error('FETCH failed');
        };
        return c;
    };

    // The check that follows a connect: nobody waits for that one either.
    await t.feed.connect();
    assert.deepEqual(t.states, ['offline: the mail check failed: FETCH failed'], 'connected, and not online');
    assert.deepEqual(t.said.error, ['the mail check failed: FETCH failed']);
    assert.deepEqual(t.messages, []);

    // One uid that fails every time: everything behind it waits, and that shows.
    arrive(box, t.client, 5, 6);
    t.client.fail.fetchOne = (uid) => {
        if (uid === 5) throw new Error('uid 5 is broken');
    };
    await t.feed.checkUnattended();
    assert.deepEqual(t.messages, [4]);
    assert.equal(t.store.get('mail-cursor').last_uid, 4);
    assert.deepEqual(t.states.slice(1), ['offline: the mail check failed: uid 5 is broken']);
    await t.feed.checkUnattended();
    assert.equal(t.states.length, 2, 'the same failure again is one more line, not one more state');
    assert.equal(t.said.error.length, 3);

    t.client.fail.fetchOne = null;
    await t.feed.checkUnattended();
    assert.deepEqual(t.messages, [4, 5, 6]);
    assert.equal(t.states.at(-1), 'online');
    await t.feed.stop();
});

test('a cursor that cannot be stored: one message is out, then the feed holds and says why; a restart repeats at most that one', async () => {
    const store = fragileStore();
    const t = setup({store});
    await t.feed.connect();
    assert.equal(store.get('mail-cursor').last_uid, 3);

    store.refuse = 'ENOSPC: no space left on device';
    arrive(t.box, t.client, 4, 5, 6);
    await t.feed.checkUnattended();
    assert.deepEqual(t.messages, [4], 'out before the store failed');
    assert.equal(store.get('mail-cursor').last_uid, 3);
    assert.deepEqual(t.states.slice(1), [
        'offline: the mail check failed: the mail cursor cannot be stored (ENOSPC: no space left on device)',
    ]);

    // Nothing more goes out while the cursor on disk is behind, and nothing twice.
    await t.feed.checkUnattended();
    await t.feed.checkUnattended();
    assert.deepEqual(t.messages, [4]);

    // A restart into the same directory passes nothing on before it knows the directory takes writes.
    const restarted = setup({box: t.box, store});
    await restarted.feed.connect();
    assert.deepEqual(restarted.messages, []);
    assert.match(restarted.states.at(-1), /^offline: the mail check failed: the mail cursor cannot be stored/);
    await restarted.feed.stop();

    // The directory is back: the first one goes on where it was.
    store.refuse = null;
    await t.feed.checkUnattended();
    assert.deepEqual(t.messages, [4, 5, 6]);
    assert.equal(store.get('mail-cursor').last_uid, 6);
    assert.equal(t.states.at(-1), 'online');
    await t.feed.stop();
});

test('a message that cannot be parsed is passed on without its content, and the inbox goes on behind it', async () => {
    const t = setup();
    const full = [];
    t.feed.on('message', (m) => full.push(m));
    await t.feed.connect();
    t.box.messages.push({uid: 4, subject: 'broken', seen: false, source: 42}, {uid: 5, subject: 'new 5', seen: false});
    t.client.mailbox.exists = 5;
    await t.feed.checkUnattended();
    assert.deepEqual(t.messages, [4, 5]);
    assert.equal(full[0].subject, '(message could not be read)');
    assert.equal(full[0].gmail_id, (1004).toString(16), 'it can still be opened by its id');
    assert.match(full[0].parse_error, /input\.once is not a function/);
    assert.equal('parse_error' in full[1], false);
    assert.equal(t.store.get('mail-cursor').last_uid, 5);
    await t.feed.stop();
});

test('a refused search is a failed check, not "0 unread": the summary keeps its last value and the reason is told', async () => {
    const t = setup();
    await t.feed.connect();
    arrive(t.box, t.client, 4);
    await t.feed.checkNew();
    assert.equal(t.summaries.at(-1).unread, 1);
    const before = t.summaries.length;

    t.client.fail.search = 'SEARCH not possible now';
    await assert.rejects(t.feed.checkNew(), /the search for unread mail failed: SEARCH not possible now/);
    assert.equal(t.summaries.length, before, 'no summary with a made-up count');
    assert.deepEqual(t.said.warn, ['imap: SEARCH not possible now']);
    await t.feed.stop();
});

test('marking read: a refused STORE rejects with what the server said, and so does a uid that is none', async () => {
    const t = setup();
    await t.feed.connect();
    arrive(t.box, t.client, 4);
    await t.feed.checkNew();

    await assert.rejects(t.feed.markSeen([4, 'x', 0]), /not a message uid: "x", 0/);
    await assert.rejects(t.feed.markSeen(undefined), /no uids/);
    assert.equal(t.box.messages[3].seen, false, 'not marked in part');

    t.client.fail.store = 'Mailbox is read-only';
    await assert.rejects(
        t.feed.markSeen([4]),
        /the mailbox did not take the read mark for uid 4: Mailbox is read-only/,
    );
    await assert.rejects(t.feed.markSeen(4, false), /did not take the unread mark for uid 4/);

    t.client.fail.store = null;
    assert.deepEqual(await t.feed.markSeen('4'), [4]);
    assert.equal(t.summaries.at(-1).unread, 0);
    await t.feed.stop();
    await assert.rejects(t.feed.markSeen([4]), /not connected to the mailbox/);
});

test('a rebuilt mailbox is a failed check: said and shown until the next one, with the cursor at the new end', async () => {
    const t = setup();
    await t.feed.connect();
    t.box.validity = 8n;
    arrive(t.box, t.client, 4);
    t.client.mailbox.uidValidity = 8n;
    await t.feed.checkUnattended();
    assert.deepEqual(t.messages, [], 'what is new cannot be told from what is old');
    assert.deepEqual(t.store.get('mail-cursor'), {uid_validity: '8', last_uid: 4});
    assert.match(t.states.at(-1), /^offline: the mail check failed: the mailbox was rebuilt \(UIDVALIDITY 7 → 8\)/);

    arrive(t.box, t.client, 5);
    await t.feed.checkUnattended();
    assert.deepEqual(t.messages, [5]);
    assert.equal(t.states.at(-1), 'online');
    await t.feed.stop();
});

test('the library itself: without a mailbox its calls answer nothing instead of throwing', async () => {
    // What FakeImap copies. A client that was never connected is in the state close() leaves.
    const c = new ImapFlow({host: '127.0.0.1', port: 9, auth: {user: 'a', pass: 'b'}, logger: false});
    assert.equal(c.usable, false);
    assert.equal(c.mailbox, false);
    assert.equal(await c.fetchOne('1', {source: true}, {uid: true}), undefined);
    assert.equal(await c.search({seen: false}, {uid: true}), undefined);
    const rows = [];
    for await (const row of c.fetch('1:*', {uid: true}, {uid: true})) rows.push(row);
    assert.deepEqual(rows, []);
});
