/**
 * The mail feed: one IMAP connection to the inbox, kept open with IDLE, so a new message is
 * seen the moment it arrives (an outbound connection: no public address needed). Every message
 * past the cursor is parsed and emitted once, oldest first; the cursor survives restarts, so
 * nothing is replayed and nothing is skipped. The first start begins at the current end of the
 * inbox: replaying history as "new" would have a consumer act on it. A message is only emitted,
 * and the cursor only moves past it, while `deliverable()` says somebody can take it.
 *
 * The feed is online while it is connected and its last check for new mail worked. A check that
 * failed is said and shown (offline, with the reason) until one works again, so mail that is not
 * being passed on never looks like a quiet inbox.
 *
 * Events: 'message' (parsed message), 'inbox' (summary), 'online', 'offline', 'auth-failed'.
 */

import {EventEmitter} from 'node:events';
import {parseMessage, unreadMessage} from './parse.js';

const MAILBOX = 'INBOX';
const RECONNECT_MIN = 5_000;
const RECONNECT_MAX = 5 * 60_000;

/**
 * A login the server refused, which no retry mends. imapflow flags every answer to its LOGIN that
 * is not OK (dist/esm/commands/login.js), `NO [UNAVAILABLE]` included, and that one is the server
 * saying "later" (RFC 5530). A connection that fails during the login comes with the socket's own
 * error and no flag.
 */
export function isAuthError(err) {
    if (!err || typeof err !== 'object') return false;
    if (err.responseCode === 535 || err.code === 'EAUTH') return true;
    return err.authenticationFailed === true && err.serverResponseCode !== 'UNAVAILABLE';
}

export function errText(err) {
    if (err && typeof err === 'object' && err.responseText) return err.responseText;
    return err instanceof Error ? err.message : String(err);
}

/** One line of what imapflow gave its logger: `{msg, err, cid, …}`. */
function imapLine(entry) {
    if (!entry || typeof entry !== 'object') return String(entry);
    const parts = [entry.msg, entry.err ? errText(entry.err) : null].filter(Boolean);
    return parts.length > 0 ? parts.join(': ') : '(no text)';
}

export class MailFeed extends EventEmitter {
    /**
     * @param {object} a
     * @param {string} a.address
     * @param {(logger: object) => import('imapflow').ImapFlow} a.createClient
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
        // The first check of a run stores the cursor before it passes anything on: a directory that
        // takes no writes is then known before a message could go out a second time after a restart.
        this.unsaved = this.cursor !== null;
        this.online = null;
        this.why = undefined;
        this.lastImapLine = null;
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
        // eslint-disable-next-line no-restricted-syntax -- not dropped: the caller holds `run` and gets the failure from it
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

    /**
     * imapflow says why a command failed only to its logger; the call itself answers false. Its
     * warnings and errors go to the log, and the last one is kept so a failed command can carry it.
     */
    imapLogger() {
        const say = (level) => (entry) => {
            this.lastImapLine = imapLine(entry);
            this.log[level](`imap: ${this.lastImapLine}`);
        };
        return {warn: say('warn'), error: say('error'), fatal: say('error')};
    }

    /** What imapflow said since `lastImapLine` was cleared, as the tail of an error message. */
    imapSaid() {
        return this.lastImapLine ? `: ${this.lastImapLine}` : '';
    }

    /** Offline again with another reason is told too: the reason is what a reader acts on. */
    setOnline(online, why) {
        if (this.online === online && (online || this.why === why)) return;
        this.online = online;
        this.why = online ? undefined : why;
        this.emit(online ? 'online' : 'offline', why);
    }

    /** The cursor moves in memory first, so a write that failed is retried before anything else is passed on. */
    saveCursor(cursor) {
        this.cursor = cursor;
        this.unsaved = true;
        try {
            this.store.set('mail-cursor', cursor);
        } catch (err) {
            throw new Error(`the mail cursor cannot be stored (${errText(err)})`);
        }
        this.unsaved = false;
    }

    start() {
        this.connectUnattended();
        const tick = setInterval(() => {
            if (this.client?.usable) this.checkUnattended();
        }, this.checkMs);
        tick.unref?.();
        this.timers.add(tick);
    }

    /**
     * A connect nobody waits for. connect() has said and shown why it failed and has planned what
     * follows (a retry, or none after a rejected login), so there is nothing left to do with it here.
     */
    connectUnattended() {
        this.connect().catch((err) => this.log.debug(`connect ended: ${errText(err)}`));
    }

    async connect() {
        if (this.stopping) return;
        const c = this.createClient(this.imapLogger());
        c.on('error', (err) => this.log.warn(`imap: ${errText(err)}`));
        c.on('exists', () => {
            if (this.client !== c || this.stopping) return;
            this.checkUnattended();
        });
        c.on('close', () => {
            if (this.client !== c || this.stopping) return;
            this.client = null;
            this.setOnline(false, 'connection dropped');
            this.scheduleReconnect();
        });
        try {
            await c.connect();
            await c.mailboxOpen(MAILBOX);
        } catch (err) {
            c.close?.();
            if (isAuthError(err)) {
                this.log.error(`login to ${this.address} rejected: ${errText(err)}`);
                this.emit('auth-failed', errText(err));
                this.setOnline(false, `login rejected: ${errText(err)}`);
            } else {
                this.log.warn(`cannot reach the mailbox: ${errText(err)}; retrying`);
                this.setOnline(false, errText(err));
                this.scheduleReconnect();
            }
            throw err;
        }
        const old = this.client;
        this.client = c;
        this.reconnectDelay = RECONNECT_MIN;
        if (old) old.close?.();
        this.log.info(`connected as ${this.address}, IDLE on ${MAILBOX}`);
        // Online follows from the first check: connected with mail that cannot be passed on is not online.
        await this.checkUnattended();
    }

    scheduleReconnect() {
        if (this.stopping) return;
        const delay = this.reconnectDelay;
        this.reconnectDelay = Math.min(RECONNECT_MAX, this.reconnectDelay * 2);
        this.later(delay, () => this.connectUnattended());
    }

    /**
     * A check nobody waits for (new mail, the clock, a new connection, a consumer that is back):
     * there is no caller to tell, so a failure is said here and shown as the feed being offline,
     * with the reason, until a check works again. When the connection itself went, its own handler
     * has shown that, and the next connection checks again from the same cursor.
     */
    async checkUnattended() {
        const c = this.client;
        try {
            await this.checkNew();
        } catch (err) {
            if (this.client !== c || !c?.usable) {
                this.log.warn(`mail check cut short by the connection: ${errText(err)}`);
                return;
            }
            const why = `the mail check failed: ${errText(err)}`;
            this.log.error(why);
            this.setOnline(false, why);
        }
    }

    /**
     * Emit every message past the cursor, oldest first, advancing the cursor after each, then the
     * inbox summary. Resolves false when there is no connection to check on; rejects when the
     * check could not be done, with the cursor before the first message that was not passed on.
     */
    async checkNew() {
        const checked = await this.serial(async () => {
            const c = this.client;
            if (!c?.usable || !c.mailbox) return null;
            const validity = String(c.mailbox.uidValidity);
            if (!this.cursor) {
                this.log.info(
                    `first connect: ${c.mailbox.exists} message(s) in the inbox; only mail arriving from now on is passed on`,
                );
                this.saveCursor({uid_validity: validity, last_uid: Number(c.mailbox.uidNext) - 1});
                return c;
            }
            if (this.unsaved) this.saveCursor(this.cursor);
            if (validity !== this.cursor.uid_validity) {
                const was = this.cursor.uid_validity;
                this.saveCursor({uid_validity: validity, last_uid: Number(c.mailbox.uidNext) - 1});
                // Not a quiet restart at the end: the mail in between is never passed on, so this check failed.
                throw new Error(
                    `the mailbox was rebuilt (UIDVALIDITY ${was} → ${validity}): mail that came since the last check cannot be told from old mail and is not passed on; mail from now on is`,
                );
            }
            // `n:*` always yields the newest message even when its uid < n; filter.
            const uids = [];
            for await (const msg of c.fetch(`${this.cursor.last_uid + 1}:*`, {uid: true}, {uid: true})) {
                if (msg.uid > this.cursor.last_uid) uids.push(msg.uid);
            }
            uids.sort((a, b) => a - b);
            for (const uid of uids) {
                const msg = await c.fetchOne(String(uid), {source: true, emailId: true, threadId: true}, {uid: true});
                let message = null;
                if (msg?.source) {
                    try {
                        message = await parseMessage(
                            msg.source,
                            {uid, emailId: msg.emailId, threadId: msg.threadId},
                            this.maxChars,
                        );
                    } catch (err) {
                        // One unparseable message must not stall the inbox behind it; the consumer still hears that it came.
                        this.log.warn(`could not parse uid ${uid}, passed on without its content: ${errText(err)}`);
                        message = unreadMessage({uid, emailId: msg.emailId, threadId: msg.threadId}, errText(err));
                    }
                } else if (msg === false && c.usable) {
                    // imapflow answers false when the message is gone (imap-flow.js fetchOne): nothing to pass on.
                    this.log.warn(`uid ${uid} left the inbox before it could be read, skipped`);
                } else {
                    // …and undefined once the connection is closed, without throwing. The cursor stays before this uid.
                    throw new Error(
                        msg
                            ? `uid ${uid} came back without its content`
                            : `the connection dropped before uid ${uid} was read`,
                    );
                }
                if (message) {
                    if (!this.deliverable()) {
                        // The cursor stays before it, so the next check finds it again.
                        this.log.warn(`uid ${uid} held: nobody can take it now; the next check passes it on`);
                        return c;
                    }
                    this.emit('message', message);
                    this.log.info(`received uid ${uid} from ${message.from_address ?? '?'}: ${message.subject}`);
                }
                // Emitted first: a cursor that cannot be stored then costs one repeat after a restart, not a message.
                this.saveCursor({uid_validity: validity, last_uid: uid});
            }
            return c;
        });
        if (!checked) return false;
        await this.publishInbox();
        if (this.client === checked && checked.usable) this.setOnline(true);
        return true;
    }

    async publishInbox() {
        await this.serial(async () => {
            const c = this.client;
            if (!c?.usable || !c.mailbox) return;
            const exists = c.mailbox.exists;
            this.lastImapLine = null;
            const unread = await c.search({seen: false}, {uid: true});
            // imapflow answers false for a SEARCH the server refused and undefined once the connection
            // is closed (imap-flow.js search); neither throws, and `[]` would publish "0 unread".
            if (!Array.isArray(unread)) {
                throw new Error(
                    c.usable && c.mailbox
                        ? `the search for unread mail failed${this.imapSaid()}`
                        : 'the connection dropped during the inbox summary',
                );
            }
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
        const given = uids === undefined || uids === null ? [] : Array.isArray(uids) ? uids : [uids];
        if (given.length === 0) throw new Error('no uids');
        const list = given.map(Number);
        const bad = given.filter((_, i) => !(Number.isInteger(list[i]) && list[i] > 0));
        if (bad.length > 0) throw new Error(`not a message uid: ${bad.map((u) => JSON.stringify(u)).join(', ')}`);
        if (!this.client?.usable) throw new Error('not connected to the mailbox');
        await this.serial(async () => {
            const c = this.client;
            if (!c?.usable) throw new Error('not connected to the mailbox');
            this.lastImapLine = null;
            const done = seen
                ? await c.messageFlagsAdd(list.join(','), ['\\Seen'], {uid: true})
                : await c.messageFlagsRemove(list.join(','), ['\\Seen'], {uid: true});
            // imapflow answers false for a STORE the server refused (commands/store.js); it does not throw.
            if (!done) {
                throw new Error(
                    `the mailbox did not take the ${seen ? 'read' : 'unread'} mark for uid ${list.join(',')}${this.imapSaid()}`,
                );
            }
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
            } catch (err) {
                this.log.debug(`logout failed (${errText(err)}); closing the connection`);
                c.close?.();
            }
        }
    }
}
