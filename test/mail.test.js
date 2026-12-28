import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';

import {MailFeed} from '../lib/mail.js';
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

/** An inbox as imapflow shows it, as far as the feed uses it. */
class FakeImap extends EventEmitter {
    constructor(box, {reject = null} = {}) {
        super();
        this.box = box;
        this.reject = reject;
        this.usable = false;
        this.mailbox = null;
    }
    async connect() {
        if (this.reject) throw this.reject;
        this.usable = true;
    }
    async mailboxOpen() {
        this.mailbox = {
            uidValidity: 7n,
            get uidNext() {
                return this._next;
            },
            exists: this.box.messages.length,
        };
        this.mailbox._next = this.box.next();
        return {...this.mailbox, uidNext: this.box.next()};
    }
    async *fetch(range, query) {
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
        const m = this.box.messages.find((x) => x.uid === Number(uid));
        return m ? {source: raw(m.uid, m.subject), emailId: String(1000 + m.uid), threadId: '1'} : null;
    }
    async search() {
        return this.box.messages.filter((m) => !m.seen).map((m) => m.uid);
    }
    async messageFlagsAdd(uids) {
        for (const u of uids.split(',')) this.box.messages.find((m) => m.uid === Number(u)).seen = true;
    }
    async messageFlagsRemove(uids) {
        for (const u of uids.split(',')) this.box.messages.find((m) => m.uid === Number(u)).seen = false;
    }
    async logout() {}
    close() {}
}

function inbox(n) {
    const box = {messages: [], next: () => (box.messages.at(-1)?.uid ?? 0) + 1};
    for (let i = 1; i <= n; i++) box.messages.push({uid: i, subject: `old ${i}`, seen: true});
    return box;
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

    box.messages.push({uid: 4, subject: 'new 4', seen: false}, {uid: 5, subject: 'new 5', seen: false});
    client.mailbox.exists = 5;
    await feed.checkNew();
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

    // A restart with the stored cursor: mail that came in meanwhile is emitted.
    box.messages.push({uid: 6, subject: 'while down', seen: false});
    const again = new MailFeed({address: 'rikkie@handijk.nl', store, log, createClient: () => new FakeImap(box)});
    const later = [];
    again.on('message', (m) => later.push(m.subject));
    await again.connect();
    assert.deepEqual(later, ['while down']);
    await again.stop();
});

test('a rejected login says so and does not retry', async () => {
    const err = Object.assign(new Error('Invalid credentials'), {authenticationFailed: true});
    const feed = new MailFeed({
        address: 'rikkie@handijk.nl',
        store: new MemoryStore(),
        log,
        createClient: () => new FakeImap(inbox(0), {reject: err}),
    });
    const failed = [];
    feed.on('auth-failed', (why) => failed.push(why));
    await assert.rejects(feed.connect());
    assert.deepEqual(failed, ['Invalid credentials']);
    assert.equal(feed.timers.size, 0, 'no reconnect scheduled');
    await feed.stop();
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
    box.messages.push({uid: 2, subject: 'new 2', seen: false}, {uid: 3, subject: 'new 3', seen: false});
    client.mailbox.exists = 3;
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
