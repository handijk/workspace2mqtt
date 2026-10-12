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

function fakeGoogle({events = {}, refuse = false} = {}) {
    const calls = [];
    const fetch = async (url) => {
        calls.push(String(url).split('?')[0]);
        if (String(url).includes('oauth2.googleapis.com/token')) {
            if (refuse) return new Response(JSON.stringify({error: 'invalid_grant'}), {status: 400});
            return new Response(JSON.stringify({access_token: 't', expires_in: 3600}));
        }
        const id = decodeURIComponent(String(url).match(/calendars\/([^/]+)\/events/)[1]);
        return new Response(JSON.stringify({items: events[id] ?? []}));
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
