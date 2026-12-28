/**
 * The mail feed: one IMAP connection to the inbox, kept open with IDLE, so a new message is
 * seen the moment it arrives (an outbound connection: no public address needed). Every message
 * past the cursor is parsed and emitted once, oldest first; the cursor survives restarts, so
 * nothing is replayed and nothing is skipped. The first start begins at the current end of the
 * inbox: replaying history as "new" would have a consumer act on it. A message is only emitted,
 * and the cursor only moves past it, while `deliverable()` says somebody can take it.
 *
 * Events: 'message' (parsed message), 'inbox' (summary), 'online', 'offline', 'auth-failed'.
 */

import {EventEmitter} from 'node:events';
import {parseMessage} from './parse.js';

const MAILBOX = 'INBOX';
const RECONNECT_MIN = 5_000;
const RECONNECT_MAX = 5 * 60_000;

export function isAuthError(err) {
    if (!err || typeof err !== 'object') return false;
    return err.authenticationFailed === true || err.responseCode === 535 || err.code === 'EAUTH';
}

export function errText(err) {
    if (err && typeof err === 'object' && err.responseText) return err.responseText;
    return err instanceof Error ? err.message : String(err);
}

export class MailFeed extends EventEmitter {
    /**
     * @param {object} a
     * @param {string} a.address
     * @param {(opts: object) => import('imapflow').ImapFlow} a.createClient
     * @param {{get: Function, set: Function}} a.store
     * @param {object} a.log
     * @param {number} [a.recent] recent messages in the inbox summary
     * @param {number} [a.maxChars] body cut-off
     * @param {number} [a.checkMs] safety check interval
     */
    constructor({address, createClient, store, log, recent = 20, maxChars = 20000, checkMs = 300_000}) {
        super();
        this.address = address;
        this.createClient = createClient;
        this.store = store;
        this.log = log;
        this.recent = recent;
        this.maxChars = maxChars;
        this.checkMs = checkMs;
        this.client = null;
        this.cursor = store.get('mail-cursor');
        this.stopping = false;
        this.reconnectDelay = RECONNECT_MIN;
        this.queue = Promise.resolve();
        this.timers = new Set();
        /** Whether a consumer can take a message now; the one that listens sets it. */
        this.deliverable = () => true;
    }

    /** imapflow must not get new commands while a fetch iterator is open. */
    serial(fn) {
        const run = this.queue.then(fn, fn);
        this.queue = run.catch(() => undefined);
        return run;
    }

    later(ms, fn) {
        const t = setTimeout(() => {
            this.timers.delete(t);
            fn();
        }, ms);
        t.unref?.();
        this.timers.add(t);
    }

    start() {
        this.connect().catch(() => undefined);
        const tick = setInterval(() => {
            if (this.client?.usable) this.checkNew().catch((err) => this.log.warn(`mail check: ${errText(err)}`));
        }, this.checkMs);
        tick.unref?.();
        this.timers.add(tick);
    }

    async connect() {
        if (this.stopping) return;
        const c = this.createClient();
        c.on('error', (err) => this.log.warn(`imap: ${errText(err)}`));
        c.on('exists', () => {
            if (this.client !== c || this.stopping) return;
            this.checkNew().catch((err) => this.log.warn(`checking new mail: ${errText(err)}`));
        });
        c.on('close', () => {
            if (this.client !== c || this.stopping) return;
            this.client = null;
            this.emit('offline', 'connection dropped');
            this.scheduleReconnect();
        });
        try {
            await c.connect();
            const box = await c.mailboxOpen(MAILBOX);
            if (!this.cursor) {
                this.cursor = {uid_validity: String(box.uidValidity), last_uid: Number(box.uidNext) - 1};
                this.store.set('mail-cursor', this.cursor);
                this.log.info(
                    `first connect: ${box.exists} message(s) in the inbox; only mail arriving from now on is passed on`,
                );
            }
        } catch (err) {
            c.close?.();
            if (isAuthError(err)) {
                this.log.error(`login to ${this.address} rejected: ${errText(err)}`);
                this.emit('auth-failed', errText(err));
                this.emit('offline', 'login rejected');
            } else {
                this.log.warn(`cannot reach the mailbox: ${errText(err)}; retrying`);
                this.emit('offline', errText(err));
                this.scheduleReconnect();
            }
            throw err;
        }
        const old = this.client;
        this.client = c;
        this.reconnectDelay = RECONNECT_MIN;
        if (old) old.close?.();
        this.log.info(`connected as ${this.address}, IDLE on ${MAILBOX}`);
        this.emit('online');
        await this.checkNew();
    }

    scheduleReconnect() {
        if (this.stopping) return;
        const delay = this.reconnectDelay;
        this.reconnectDelay = Math.min(RECONNECT_MAX, this.reconnectDelay * 2);
        this.later(delay, () => this.connect().catch(() => undefined));
    }

    /** Emit every message past the cursor, oldest first, advancing the cursor after each. */
    async checkNew() {
        await this.serial(async () => {
            const c = this.client;
            if (!c?.usable || !this.cursor || !c.mailbox) return;
            const validity = String(c.mailbox.uidValidity);
            if (validity !== this.cursor.uid_validity) {
                this.log.warn(`UIDVALIDITY changed (${this.cursor.uid_validity} → ${validity}); starting from the end`);
                this.cursor = {uid_validity: validity, last_uid: Number(c.mailbox.uidNext) - 1};
                this.store.set('mail-cursor', this.cursor);
                return;
            }
            // `n:*` always yields the newest message even when its uid < n; filter.
            const uids = [];
            for await (const msg of c.fetch(`${this.cursor.last_uid + 1}:*`, {uid: true}, {uid: true})) {
                if (msg.uid > this.cursor.last_uid) uids.push(msg.uid);
            }
            uids.sort((a, b) => a - b);
            for (const uid of uids) {
                const msg = await c.fetchOne(String(uid), {source: true, emailId: true, threadId: true}, {uid: true});
                if (msg?.source) {
                    try {
                        const message = await parseMessage(
                            msg.source,
                            {uid, emailId: msg.emailId, threadId: msg.threadId},
                            this.maxChars,
                        );
                        if (!this.deliverable()) {
                            // The cursor stays before it, so the next check finds it again.
                            this.log.warn(`uid ${uid} held: nobody can take it now; the next check passes it on`);
                            return;
                        }
                        this.emit('message', message);
                        this.log.info(`received uid ${uid} from ${message.from_address ?? '?'}: ${message.subject}`);
                    } catch (err) {
                        // One unparseable message must not stall the inbox behind it.
                        this.log.warn(`could not parse uid ${uid}, skipped: ${errText(err)}`);
                    }
                }
                this.cursor = {uid_validity: validity, last_uid: uid};
                this.store.set('mail-cursor', this.cursor);
            }
        });
        await this.publishInbox();
    }

    async publishInbox() {
        await this.serial(async () => {
            const c = this.client;
            if (!c?.usable || !c.mailbox) return;
            const exists = c.mailbox.exists;
            const unread = (await c.search({seen: false}, {uid: true})) || [];
            const recent = [];
            if (exists > 0) {
                const from = Math.max(1, exists - this.recent + 1);
                for await (const msg of c.fetch(`${from}:*`, {uid: true, envelope: true, flags: true})) {
                    const f = msg.envelope?.from?.[0];
                    recent.push({
                        uid: msg.uid,
                        date: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : null,
                        from: f ? (f.name ? `${f.name} <${f.address ?? ''}>` : (f.address ?? null)) : null,
                        subject: msg.envelope?.subject ?? '(no subject)',
                        seen: msg.flags?.has('\\Seen') ?? false,
                    });
                }
            }
            recent.reverse();
            if (this.client !== c) return;
            this.emit('inbox', {address: this.address, total: exists, unread: unread.length, recent});
        });
    }

    /** Mark messages read (or unread again); the inbox summary follows. */
    async markSeen(uids, seen = true) {
        const list = (Array.isArray(uids) ? uids : [uids]).map(Number).filter((u) => Number.isInteger(u) && u > 0);
        if (list.length === 0) throw new Error('no uids');
        if (!this.client?.usable) throw new Error('not connected to the mailbox');
        await this.serial(async () => {
            if (seen) await this.client.messageFlagsAdd(list.join(','), ['\\Seen'], {uid: true});
            else await this.client.messageFlagsRemove(list.join(','), ['\\Seen'], {uid: true});
        });
        await this.publishInbox();
        return list;
    }

    async stop() {
        this.stopping = true;
        for (const t of this.timers) clearTimeout(t);
        this.timers.clear();
        const c = this.client;
        this.client = null;
        if (c) {
            try {
                await c.logout();
            } catch {
                c.close?.();
            }
        }
    }
}
