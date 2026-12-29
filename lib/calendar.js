/**
 * The calendar feed: the followed calendars read every poll interval over the Calendar API with
 * an OAuth refresh token, each published as its upcoming events, and every difference with the
 * previous read emitted as a change (created, updated, cancelled). Polling, not push: push needs
 * a public HTTPS webhook. The snapshot survives restarts, so a restart replays nothing; the very
 * first read emits the whole horizon once, marked first_run.
 *
 * A change is emitted before the snapshot moves past it, and only while `deliverable()` says
 * somebody can take it: a change that is held, or whose snapshot could not be stored, is found
 * again by a later read. After a restart that can mean a change twice, never a change lost.
 *
 * The feed is online while its last read got every followed calendar. One that could not be read
 * keeps its previous state and takes the feed offline, with the reason; the others are still
 * published.
 *
 * Events: 'calendar' ({key, id, events}), 'change' ({type, event, first_run}), 'online',
 * 'offline', 'auth-failed'.
 */

import {EventEmitter} from 'node:events';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API_BASE = 'https://www.googleapis.com/calendar/v3';

export class AuthRevokedError extends Error {}

/** `<key>=<calendar id>,...` → [{key, id}] */
export function parseCalendars(spec) {
    const out = [];
    for (const part of String(spec ?? '').split(',')) {
        const s = part.trim();
        if (!s) continue;
        const i = s.indexOf('=');
        if (i <= 0) throw new Error(`calendar "${s}" is not <key>=<calendar id>`);
        const key = s
            .slice(0, i)
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '_');
        const id = s.slice(i + 1).trim();
        if (!key || !id) throw new Error(`calendar "${s}" is not <key>=<calendar id>`);
        if (out.some((c) => c.key === key)) throw new Error(`calendar key "${key}" appears twice`);
        out.push({key, id});
    }
    return out;
}

export function normalize(ev, calendarId, key) {
    return {
        id: ev.id,
        calendar_id: calendarId,
        calendar: key,
        summary: ev.summary ?? '(no title)',
        description: ev.description ?? null,
        location: ev.location ?? null,
        start: ev.start?.dateTime ?? ev.start?.date ?? '',
        end: ev.end?.dateTime ?? ev.end?.date ?? '',
        all_day: !ev.start?.dateTime,
        status: ev.status ?? 'confirmed',
        recurring_event_id: ev.recurringEventId ?? null,
        organizer: ev.organizer?.email ?? null,
        attendees: (ev.attendees ?? []).map((a) => a.email).filter(Boolean),
        my_response: ev.attendees?.find((a) => a.self)?.responseStatus ?? null,
        updated: ev.updated ?? '',
        html_link: ev.htmlLink ?? null,
    };
}

/**
 * One calendar's read against what was there before.
 * @param {Record<string, string>} prev id → updated, from the last read
 * @param {object[]} events this read, cancelled ones included
 * @param {object[]} prevLive the live events of the last read (for the ones that silently left)
 * @returns {{seen: Record<string, string>, live: object[], changes: {type: string, event: object}[]}}
 */
export function diffCalendar(prev, events, prevLive = []) {
    const seen = {};
    const live = [];
    const changes = [];
    for (const ev of events) {
        if (ev.status === 'cancelled') {
            if (prev[ev.id]) changes.push({type: 'cancelled', event: ev});
            continue;
        }
        seen[ev.id] = ev.updated;
        live.push(ev);
        if (!(ev.id in prev)) changes.push({type: 'created', event: ev});
        else if (prev[ev.id] !== ev.updated) changes.push({type: 'updated', event: ev});
    }
    // In the horizon last time, gone now without a cancelled marker (moved out of the window, or
    // deleted longer ago than Google keeps tombstones): a consumer only needs to know it's gone.
    for (const id of Object.keys(prev)) {
        if (id in seen || changes.some((c) => c.event.id === id)) continue;
        const stale = prevLive.find((e) => e.id === id);
        if (stale) changes.push({type: 'cancelled', event: {...stale, status: 'cancelled'}});
    }
    return {seen, live, changes};
}

export class CalendarFeed extends EventEmitter {
    /**
     * @param {object} a
     * @param {{client_id: string, client_secret: string, refresh_token: string}} a.oauth
     * @param {{key: string, id: string}[]} a.calendars
     * @param {{get: Function, set: Function}} a.store
     * @param {object} a.log
     * @param {number} [a.horizonDays]
     * @param {number} [a.pollMs]
     * @param {typeof fetch} [a.fetch]
     */
    constructor({oauth, calendars, store, log, horizonDays = 14, pollMs = 300_000, fetch: fetchFn = globalThis.fetch}) {
        super();
        this.oauth = oauth;
        this.calendars = calendars;
        this.store = store;
        this.log = log;
        this.horizonDays = horizonDays;
        this.pollMs = pollMs;
        this.fetch = fetchFn;
        this.accessToken = null;
        this.snapshot = store.get('calendar-snapshot', {});
        this.latest = new Map(Object.entries(store.get('calendar-latest', {})));
        this.inFlight = null;
        this.timer = null;
        this.revoked = false;
        this.online = null;
        this.why = undefined;
        /** Whether a consumer can take a change now; the one that listens sets it. */
        this.deliverable = () => true;
    }

    async token() {
        if (this.accessToken && this.accessToken.expiresAt > Date.now() + 60_000) return this.accessToken.value;
        const res = await this.fetch(TOKEN_URL, {
            method: 'POST',
            headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            body: new URLSearchParams({
                grant_type: 'refresh_token',
                refresh_token: this.oauth.refresh_token,
                client_id: this.oauth.client_id,
                client_secret: this.oauth.client_secret,
            }),
        });
        const text = await res.text();
        if (!res.ok) {
            let code = '';
            try {
                code = JSON.parse(text).error ?? '';
            } catch (err) {
                this.log.debug(`the token answer is not JSON (${err.message}); taken as text`);
            }
            if (code === 'invalid_grant')
                throw new AuthRevokedError(`Google refused the refresh token (invalid_grant)`);
            throw new Error(`token request failed: ${res.status} ${text.slice(0, 200)}`);
        }
        const data = JSON.parse(text);
        this.accessToken = {value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000};
        return this.accessToken.value;
    }

    async api(path) {
        const res = await this.fetch(`${API_BASE}${path}`, {headers: {Authorization: `Bearer ${await this.token()}`}});
        if (!res.ok) {
            let detail = await res.text();
            try {
                detail = JSON.parse(detail).error?.message ?? detail;
            } catch (err) {
                this.log.debug(`the error answer is not JSON (${err.message}); taken as text`);
            }
            throw new Error(`Google Calendar GET ${path.split('?')[0]}: ${res.status} ${detail}`);
        }
        return res.json();
    }

    async events(calendarId, key, from, to) {
        const out = [];
        let pageToken;
        do {
            const q = new URLSearchParams({
                singleEvents: 'true',
                orderBy: 'startTime',
                timeMin: from.toISOString(),
                timeMax: to.toISOString(),
                maxResults: '250',
                showDeleted: 'true',
            });
            if (pageToken) q.set('pageToken', pageToken);
            const page = await this.api(`/calendars/${encodeURIComponent(calendarId)}/events?${q}`);
            // Only an event list may read as "no events": every event known so far is announced as
            // cancelled when a read comes back empty.
            if (page?.kind !== 'calendar#events' || (page.items !== undefined && !Array.isArray(page.items)))
                throw new Error(`Google Calendar answered ${calendarId} with something that is not an event list`);
            for (const ev of page.items ?? []) out.push(normalize(ev, calendarId, key));
            pageToken = page.nextPageToken;
        } while (pageToken);
        return out;
    }

    start() {
        this.pollUnattended();
        this.timer = setInterval(() => this.pollUnattended(), this.pollMs);
        this.timer.unref?.();
    }

    /**
     * A poll nobody waits for (the feed's own clock, a consumer that is back): there is no caller
     * to tell, so a failure is said here and shown as the feed being offline, with the reason.
     */
    pollUnattended() {
        this.poll().catch((err) => {
            const why = `the calendar poll failed: ${err instanceof Error ? err.message : String(err)}`;
            this.log.error(why);
            this.setOnline(false, why);
        });
    }

    /**
     * A read somebody asked for and waits for. It fails when the calendars were not all read (a
     * refused token included: that poll resolves without reading), where a read on the clock shows
     * that as the feed being offline.
     */
    async refresh() {
        await this.poll();
        if (this.online === false) throw new Error(this.why ?? 'the calendars could not be read');
    }

    poll() {
        if (this.revoked) return Promise.resolve();
        if (!this.inFlight) this.inFlight = this.doPoll().finally(() => (this.inFlight = null));
        return this.inFlight;
    }

    async doPoll() {
        const from = new Date();
        const to = new Date(from.getTime() + this.horizonDays * 86_400_000);
        const firstRun = Object.keys(this.snapshot).length === 0;
        const next = {};
        const latest = new Map(this.latest);
        const failures = [];
        const changes = [];
        for (const cal of this.calendars) {
            let events;
            try {
                events = await this.events(cal.id, cal.key, from, to);
            } catch (err) {
                if (err instanceof AuthRevokedError) {
                    this.revoked = true;
                    this.log.error(`${err.message}; the calendar feed stops until it gets a new token`);
                    this.emit('auth-failed', err.message);
                    // With the same words as the 'auth-failed' item, so the reason a reader looks for stays.
                    this.setOnline(false, `token refused: ${err.message}`);
                    return;
                }
                failures.push(`${cal.key}: ${err.message}`);
                // A transient failure keeps the previous state, so it is not "cancelled" now and "created" later.
                if (this.snapshot[cal.id]) next[cal.id] = this.snapshot[cal.id];
                continue;
            }
            const {seen, live, changes: c} = diffCalendar(this.snapshot[cal.id] ?? {}, events, this.latest.get(cal.id));
            next[cal.id] = seen;
            latest.set(cal.id, live);
            changes.push(...c);
            this.emit('calendar', {
                key: cal.key,
                id: cal.id,
                horizon_days: this.horizonDays,
                events: [...live].sort((a, b) => a.start.localeCompare(b.start)),
            });
        }
        if (changes.length > 0 && !this.deliverable()) {
            // The snapshot stays where it is, so the next read finds the same differences.
            this.log.warn(`${changes.length} change(s) held: nobody can take them now; the next read finds them again`);
        } else {
            // Emitted first: a snapshot that cannot be stored then costs a repeat after a restart, not a change.
            for (const change of changes) this.emit('change', {...change, first_run: firstRun});
            if (changes.length > 0)
                this.log.info(
                    `${changes.length} change(s): ${changes.map((c) => `${c.type} ${c.event.calendar}:${c.event.summary}`).join(', ')}`,
                );
            this.snapshot = next;
            this.latest = latest;
            this.store.set('calendar-snapshot', this.snapshot);
            this.store.set('calendar-latest', Object.fromEntries(this.latest));
        }
        if (failures.length === 0) {
            this.setOnline(true);
        } else if (failures.length === this.calendars.length) {
            this.log.warn(`every calendar read failed: ${failures.join('; ')}`);
            this.setOnline(false, failures.join('; '));
        } else {
            // The calendar that fails keeps its last content and announces nothing: that is not "online".
            const others = this.calendars.length - failures.length;
            this.log.warn(`calendar read failed: ${failures.join('; ')}`);
            this.setOnline(
                false,
                `${failures.join('; ')} (the other ${others === 1 ? 'calendar was' : `${others} calendars were`} read)`,
            );
        }
    }

    /** Offline again with another reason is told too: the reason is what a reader acts on. */
    setOnline(online, why) {
        if (this.online === online && (online || this.why === why)) return;
        this.online = online;
        this.why = online ? undefined : why;
        this.emit(online ? 'online' : 'offline', why);
    }

    stop() {
        clearInterval(this.timer);
    }
}
