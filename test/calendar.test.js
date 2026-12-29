import {test} from 'node:test';
import assert from 'node:assert/strict';

import {CalendarFeed, diffCalendar, normalize, parseCalendars} from '../lib/calendar.js';
import {MemoryStore} from '../lib/store.js';

const log = {info() {}, warn() {}, debug() {}, error() {}};
const ev = (id, updated, extra = {}) =>
    normalize(
        {id, updated, summary: id, start: {dateTime: '2026-10-12T10:00:00Z'}, end: {date: ''}, ...extra},
        'c',
        'k',
    );

test('calendars from the option', () => {
    assert.deepEqual(parseCalendars('agent=primary, Han Dijk=han@example.com'), [
        {key: 'agent', id: 'primary'},
        {key: 'han_dijk', id: 'han@example.com'},
    ]);
    assert.throws(() => parseCalendars('nokey'), /<key>=<calendar id>/);
    assert.throws(() => parseCalendars('a=x,a=y'), /twice/);
});

test('a read against the last one: created, updated, cancelled, and the ones that silently left', () => {
    const prev = {a: '1', b: '1', c: '1', d: '1'};
    const prevLive = ['a', 'b', 'c', 'd'].map((id) => ev(id, '1'));
    const now = [ev('a', '1'), ev('b', '2'), ev('c', '2', {status: 'cancelled'}), ev('e', '1')];
    const {seen, live, changes} = diffCalendar(prev, now, prevLive);
    assert.deepEqual(seen, {a: '1', b: '2', e: '1'});
    assert.deepEqual(
        live.map((e) => e.id),
        ['a', 'b', 'e'],
    );
    assert.deepEqual(
        changes.map((c) => `${c.type} ${c.event.id}`),
        ['updated b', 'cancelled c', 'created e', 'cancelled d'],
    );
});

/**
 * Google as the feed meets it. An event list says what it is (`kind`, Calendar API v3 schema
 * "Events"). `broken` gives a calendar another answer: a number is an error status, anything
 * else is the body of a 200.
 */
function fakeGoogle({events = {}, refuse = false, broken = {}} = {}) {
    const calls = [];
    const fetch = async (url) => {
        calls.push(String(url).split('?')[0]);
        if (String(url).includes('oauth2.googleapis.com/token')) {
            if (refuse) return new Response(JSON.stringify({error: 'invalid_grant'}), {status: 400});
            return new Response(JSON.stringify({access_token: 't', expires_in: 3600}));
        }
        const id = decodeURIComponent(String(url).match(/calendars\/([^/]+)\/events/)[1]);
        if (typeof broken[id] === 'number')
            return new Response(JSON.stringify({error: {message: 'Not Found'}}), {status: broken[id]});
        if (id in broken) return new Response(JSON.stringify(broken[id]));
        return new Response(JSON.stringify({kind: 'calendar#events', items: events[id] ?? []}));
    };
    return {fetch, calls};
}

test('the feed: first run, a quiet restart, a change, and a refused token', async () => {
    const store = new MemoryStore();
    const g = fakeGoogle({
        events: {primary: [{id: 'x', updated: '1', summary: 'Dentist', start: {dateTime: '2026-10-13T09:00:00Z'}}]},
    });
    const make = () =>
        new CalendarFeed({
            oauth: {client_id: 'i', client_secret: 's', refresh_token: 'r'},
            calendars: [{key: 'agent', id: 'primary'}],
            store,
            log,
            fetch: g.fetch,
        });
    let feed = make();
    const seen = [];
    feed.on('change', (c) => seen.push(c));
    const published = [];
    feed.on('calendar', (c) => published.push(c));
    await feed.poll();
    assert.deepEqual(
        seen.map((c) => [c.type, c.event.summary, c.first_run]),
        [['created', 'Dentist', true]],
    );
    assert.equal(published[0].events[0].calendar, 'agent');
    assert.equal(feed.online, true);

    // A restart with the stored snapshot replays nothing.
    feed = make();
    const after = [];
    feed.on('change', (c) => after.push(c));
    await feed.poll();
    assert.deepEqual(after, []);

    // An update.
    g.calls.length = 0;
    const g2 = fakeGoogle({
        events: {
            primary: [{id: 'x', updated: '2', summary: 'Dentist 10:00', start: {dateTime: '2026-10-13T10:00:00Z'}}],
        },
    });
    feed.fetch = g2.fetch;
    await feed.poll();
    assert.deepEqual(
        after.map((c) => [c.type, c.event.summary, c.first_run]),
        [['updated', 'Dentist 10:00', false]],
    );

    // A refused token stops the feed and says so.
    const refused = make();
    refused.fetch = fakeGoogle({refuse: true}).fetch;
    const failed = [];
    refused.on('auth-failed', (why) => failed.push(why));
    await refused.poll();
    assert.match(failed[0], /invalid_grant/);
    assert.equal(refused.revoked, true);
    assert.equal(refused.online, false);
});

function feedOn(store, logger = log) {
    return new CalendarFeed({
        oauth: {client_id: 'i', client_secret: 's', refresh_token: 'r'},
        calendars: [{key: 'agent', id: 'primary'}],
        store,
        log: logger,
        fetch: fakeGoogle().fetch,
    });
}
const item = (id, updated, summary = id) => ({id, updated, summary, start: {dateTime: '2026-10-13T09:00:00Z'}});
const reads = (feed, ...items) => (feed.fetch = fakeGoogle({events: {primary: items}}).fetch);

test('a snapshot that cannot be stored: the change is out first, the failure is said and shown, a restart repeats it', async () => {
    const store = new MemoryStore();
    const set = store.set.bind(store);
    let refuse = null;
    store.set = (key, value) => {
        if (refuse) throw new Error(refuse);
        set(key, value);
    };
    const errors = [];
    const feed = feedOn(store, {...log, error: (m) => errors.push(m)});
    const changes = [];
    const states = [];
    feed.on('change', (c) => changes.push(`${c.type} ${c.event.summary}`));
    feed.on('online', () => states.push('online'));
    feed.on('offline', (why) => states.push(`offline: ${why}`));
    reads(feed, item('x', '1', 'Dentist'));
    await feed.poll();
    assert.deepEqual(states, ['online']);

    // The clock's own poll, with the data directory full.
    refuse = 'ENOSPC: no space left on device';
    reads(feed, item('x', '2', 'Dentist 10:00'));
    feed.pollUnattended();
    await assert.rejects(feed.poll(), /ENOSPC/);
    assert.deepEqual(changes, ['created Dentist', 'updated Dentist 10:00'], 'out before the store failed');
    assert.deepEqual(errors, ['the calendar poll failed: ENOSPC: no space left on device']);
    assert.deepEqual(states.slice(1), ['offline: the calendar poll failed: ENOSPC: no space left on device']);

    // The same failure again is one more line, not one more state; another reason is told.
    feed.pollUnattended();
    await assert.rejects(feed.poll(), /ENOSPC/);
    assert.equal(errors.length, 2);
    assert.equal(states.length, 2);
    refuse = 'EACCES: permission denied';
    feed.pollUnattended();
    await assert.rejects(feed.poll(), /EACCES/);
    assert.deepEqual(states.slice(2), ['offline: the calendar poll failed: EACCES: permission denied']);
    assert.equal(changes.length, 2, 'not twice in one process');

    // A restart on the snapshot that was never stored: the change comes again, it is not lost.
    refuse = null;
    const restarted = feedOn(store);
    const again = [];
    restarted.on('change', (c) => again.push(`${c.type} ${c.event.summary}`));
    reads(restarted, item('x', '2', 'Dentist 10:00'));
    await restarted.poll();
    assert.deepEqual(again, ['updated Dentist 10:00']);

    // And the first one recovers with the directory.
    feed.pollUnattended();
    await feed.poll();
    assert.equal(states.at(-1), 'online');
    assert.equal(changes.length, 2);
});

test('a change nobody can take is held, the snapshot with it, until somebody can', async () => {
    const store = new MemoryStore();
    const warnings = [];
    const feed = feedOn(store, {...log, warn: (m) => warnings.push(m)});
    let taken = false;
    feed.deliverable = () => taken;
    const changes = [];
    feed.on('change', (c) => changes.push(`${c.type} ${c.event.id}${c.first_run ? ' first_run' : ''}`));

    // The first read with nobody there stays the first read.
    reads(feed, item('x', '1'), item('y', '1'));
    await feed.poll();
    assert.deepEqual(changes, []);
    assert.equal(store.get('calendar-snapshot'), null);
    assert.match(warnings.at(-1), /2 change\(s\) held/);
    assert.equal(feed.online, true, 'the read itself worked');
    taken = true;
    await feed.poll();
    assert.deepEqual(changes, ['created x first_run', 'created y first_run']);
    const stored = store.get('calendar-snapshot');
    assert.deepEqual(stored, {primary: {x: '1', y: '1'}});

    // An update, and an event that left without a cancelled marker, while nobody listens.
    taken = false;
    changes.length = 0;
    reads(feed, item('x', '2'));
    await feed.poll();
    await feed.poll();
    assert.deepEqual(changes, []);
    assert.deepEqual(store.get('calendar-snapshot'), stored);
    taken = true;
    await feed.poll();
    assert.deepEqual(changes, ['updated x', 'cancelled y']);
    assert.deepEqual(store.get('calendar-snapshot'), {primary: {x: '2'}});
    await feed.poll();
    assert.equal(changes.length, 2, 'nothing twice');
});

function two(store = new MemoryStore(), logger = log) {
    const feed = new CalendarFeed({
        oauth: {client_id: 'i', client_secret: 's', refresh_token: 'r'},
        calendars: [
            {key: 'agent', id: 'primary'},
            {key: 'family', id: 'fam'},
        ],
        store,
        log: logger,
        fetch: fakeGoogle().fetch,
    });
    const seen = {changes: [], published: [], states: []};
    feed.on('change', (c) => seen.changes.push(`${c.type} ${c.event.calendar}:${c.event.id}`));
    feed.on('calendar', (c) => seen.published.push(`${c.key}:${c.events.map((e) => e.id).join(',')}`));
    feed.on('online', () => seen.states.push('online'));
    feed.on('offline', (why) => seen.states.push(`offline: ${why}`));
    return {feed, seen};
}

test('one calendar of several that cannot be read: the others go on, the feed is offline and names it', async () => {
    const {feed, seen} = two();
    feed.fetch = fakeGoogle({events: {primary: [item('a', '1')], fam: [item('f', '1')]}}).fetch;
    await feed.poll();
    assert.deepEqual(seen.states, ['online']);

    // The family calendar is unshared; the agent's own gets a new appointment.
    seen.changes.length = 0;
    seen.published.length = 0;
    feed.fetch = fakeGoogle({events: {primary: [item('a', '1'), item('b', '1')]}, broken: {fam: 404}}).fetch;
    await feed.poll();
    assert.deepEqual(seen.changes, ['created agent:b'], 'nothing of the unread calendar is announced as cancelled');
    assert.deepEqual(seen.published, ['agent:a,b']);
    assert.deepEqual(seen.states.slice(1), [
        'offline: family: Google Calendar GET /calendars/fam/events: 404 Not Found (the other calendar was read)',
    ]);
    await assert.rejects(feed.refresh(), /family: .*404 Not Found/, 'somebody who asks for a read hears it');

    // Shared again.
    feed.fetch = fakeGoogle({events: {primary: [item('a', '1'), item('b', '1')], fam: [item('f', '1')]}}).fetch;
    await feed.refresh();
    assert.equal(seen.states.at(-1), 'online');
    assert.deepEqual(seen.changes, ['created agent:b'], 'and its events were never lost or repeated');
});

test('a 200 that is not an event list is a failed read, not an empty calendar', async () => {
    const {feed, seen} = two();
    feed.fetch = fakeGoogle({events: {primary: [item('a', '1')], fam: [item('f', '1')]}}).fetch;
    await feed.poll();
    seen.changes.length = 0;

    feed.fetch = fakeGoogle({events: {primary: [item('a', '1')]}, broken: {fam: {error: 'try later'}}}).fetch;
    await feed.poll();
    assert.deepEqual(seen.changes, [], 'no event is announced as cancelled');
    assert.match(
        seen.states.at(-1),
        /^offline: family: Google Calendar answered fam with something that is not an event list/,
    );

    // An event list without `items` is an empty one; only then are its events gone.
    feed.fetch = fakeGoogle({events: {primary: [item('a', '1')]}, broken: {fam: {kind: 'calendar#events'}}}).fetch;
    await feed.poll();
    assert.deepEqual(seen.changes, ['cancelled family:f']);
    assert.equal(seen.states.at(-1), 'online');
});

test('a read somebody asked for on a feed whose token was refused fails with that reason', async () => {
    const {feed, seen} = two();
    feed.fetch = fakeGoogle({refuse: true}).fetch;
    await assert.rejects(feed.refresh(), /^Error: token refused: Google refused the refresh token \(invalid_grant\)$/);
    assert.deepEqual(seen.states, ['offline: token refused: Google refused the refresh token (invalid_grant)']);
    const calls = fakeGoogle({refuse: true});
    feed.fetch = calls.fetch;
    await assert.rejects(feed.refresh(), /token refused/, 'and again, without asking Google');
    assert.deepEqual(calls.calls, []);
    await feed.poll();
    assert.equal(seen.states.length, 1, 'the clock stays quiet about what is already shown');
});
