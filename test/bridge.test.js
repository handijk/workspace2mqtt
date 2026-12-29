import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';

import {createAdapter, parsePayload} from 'mqtt-interfaces-core';
import {WorkspaceBridge} from '../lib/bridge.js';
import {CalendarFeed} from '../lib/calendar.js';
import {MailFeed} from '../lib/mail.js';
import {withResult} from '../lib/result.js';
import {MemoryStore} from '../lib/store.js';

const log = {info() {}, warn() {}, debug() {}, error() {}};

function fakeAdapter() {
    return {
        log,
        status: new Map(),
        events: [],
        connected: null,
        pubStatus(item, value, opts = {}) {
            if (opts.retain === false) this.events.push([item, value]);
            else this.status.set(item, value);
        },
        setDeviceConnected(v) {
            this.connected = v;
        },
    };
}

class FakeFeed extends EventEmitter {
    constructor(extra) {
        super();
        Object.assign(this, extra);
        this.calls = [];
    }
    start() {
        this.calls.push('start');
    }
    async markSeen(uids, seen) {
        this.calls.push(`seen ${uids} ${seen}`);
        return uids;
    }
    async checkNew() {
        this.calls.push('check');
        return this.connected ?? true;
    }
    async checkUnattended() {
        this.calls.push('check unattended');
    }
    async refresh() {
        this.calls.push('refresh');
    }
    pollUnattended() {
        this.calls.push('unattended');
    }
    stop() {}
}

test('feeds become items and events; connected only when both are online; commands', async () => {
    const adapter = fakeAdapter();
    const mail = new FakeFeed({address: 'rikkie@handijk.nl'});
    const calendar = new FakeFeed({calendars: [{key: 'agent', id: 'primary'}]});
    const bridge = new WorkspaceBridge({adapter, mail, calendar});
    bridge.start();
    assert.equal(adapter.status.get('mail/address'), 'rikkie@handijk.nl');
    assert.deepEqual(adapter.status.get('calendar/calendars'), [{key: 'agent', id: 'primary'}]);
    assert.equal(adapter.connected, false);

    mail.emit('online');
    assert.equal(adapter.connected, false, 'the calendar is not online yet');
    calendar.emit('online');
    assert.equal(adapter.connected, true);

    mail.emit('message', {uid: 1, subject: 'hi'});
    mail.emit('inbox', {total: 1, unread: 1, recent: []});
    calendar.emit('calendar', {key: 'agent', events: []});
    calendar.emit('change', {type: 'created', event: {id: 'x'}, first_run: false});
    assert.deepEqual(adapter.events, [
        ['mail/message', {uid: 1, subject: 'hi'}],
        ['calendar/change', {type: 'created', event: {id: 'x'}, first_run: false}],
    ]);
    assert.equal(adapter.status.get('mail/inbox').unread, 1);
    assert.deepEqual(adapter.status.get('calendar/agent'), {key: 'agent', events: []});

    calendar.emit('offline', 'Google down');
    assert.equal(adapter.connected, false);
    assert.equal(adapter.status.get('calendar/error'), 'Google down');

    await bridge.handleSet(['mail', 'seen'], {uids: [4], seen: false});
    await bridge.handleSet(['mail', 'check'], true);
    await bridge.handleSet(['calendar', 'refresh'], true);
    assert.deepEqual(mail.calls, ['start', 'seen 4 false', 'check']);
    assert.deepEqual(calendar.calls, ['start', 'refresh']);
    await assert.rejects(bridge.handleSet(['nope'], 1), /unknown command/);

    // A check that could not be done is not a check that found nothing.
    mail.connected = false;
    await assert.rejects(bridge.handleSet(['mail', 'check'], true), /not connected to the mailbox/);
});

test('mail only: connected follows the mail feed alone', () => {
    const adapter = fakeAdapter();
    const mail = new FakeFeed({address: 'a@b.c'});
    new WorkspaceBridge({adapter, mail}).start();
    mail.emit('online');
    assert.equal(adapter.connected, true);
});

test('the feeds hold while mqtt is away, and are asked for what they held when it is back', async () => {
    const warnings = [];
    const adapter = {...fakeAdapter(), log: {...log, warn: (m) => warnings.push(m)}, mqttConnected: false};
    const mail = new FakeFeed({address: 'a@b.c'});
    const calendar = new FakeFeed({calendars: []});
    const bridge = new WorkspaceBridge({adapter, mail, calendar});
    bridge.start();
    assert.equal(mail.deliverable(), false);
    assert.equal(calendar.deliverable(), false);

    adapter.mqttConnected = true;
    assert.equal(mail.deliverable(), true);
    assert.equal(calendar.deliverable(), true);
    bridge.onMqttConnect();
    // Nobody waits for these: each feed says and shows a failure itself.
    assert.deepEqual(mail.calls, ['start', 'check unattended']);
    assert.deepEqual(calendar.calls, ['start', 'unattended']);
    assert.deepEqual(warnings, []);
});

/** An mqtt client as the adapter uses it: what it was given to publish, and the connection as events. */
class FakeMqtt extends EventEmitter {
    published = [];
    publish(topic, payload) {
        this.published.push([topic, parsePayload(payload)]);
    }
    subscribe() {}
    end() {}
}

test('through the real adapter: a calendar change made while mqtt is away is published once it is back', async () => {
    const client = new FakeMqtt();
    const google = {primary: [{id: 'x', updated: '1', summary: 'Dentist', start: {dateTime: '2026-10-13T09:00:00Z'}}]};
    const calendar = new CalendarFeed({
        oauth: {client_id: 'i', client_secret: 's', refresh_token: 'r'},
        calendars: [{key: 'agent', id: 'primary'}],
        store: new MemoryStore(),
        log,
        fetch: async (url) =>
            String(url).includes('/token')
                ? new Response(JSON.stringify({access_token: 't', expires_in: 3600}))
                : new Response(JSON.stringify({kind: 'calendar#events', items: google.primary})),
    });
    let bridge = null;
    const adapter = createAdapter({
        pkg: {name: 'workspace2mqtt', version: '0.0.0'},
        config: {name: 'workspace', mqttUrl: 'mqtt://fake', jsonPayloads: true, haDiscovery: false, statsInterval: 0},
        log,
        onMqttConnect: () => bridge.onMqttConnect(),
        mqttConnect: () => client,
    });
    bridge = new WorkspaceBridge({adapter, calendar});
    const changes = () =>
        client.published
            .filter(([topic]) => topic === 'workspace/status/calendar/change')
            .map(([, c]) => `${c.type} ${c.event.summary}${c.first_run ? ' first_run' : ''}`);
    try {
        // As index.js does: the adapter starts connecting, the feeds start right away.
        adapter.start();
        bridge.start();
        await calendar.poll();
        assert.deepEqual(client.published, [], 'nothing can be published before the connection');
        assert.deepEqual(calendar.snapshot, {});

        // No poll is asked for here: the connection itself has the feed read again.
        client.emit('connect');
        await calendar.inFlight;
        assert.deepEqual(changes(), ['created Dentist first_run']);

        // The broker goes away, the appointment moves, the broker comes back.
        client.emit('close');
        google.primary[0] = {...google.primary[0], updated: '2', summary: 'Dentist 10:00'};
        await calendar.poll();
        assert.deepEqual(changes(), ['created Dentist first_run']);
        client.emit('connect');
        await calendar.inFlight;
        assert.deepEqual(changes(), ['created Dentist first_run', 'updated Dentist 10:00']);
    } finally {
        await bridge.stop();
    }
});

/** The real adapter on a fake mqtt client, connected. */
function wired({timeoutMs} = {}) {
    const client = new FakeMqtt();
    const warnings = [];
    let onSet = null;
    let bridge = null;
    const adapter = createAdapter({
        pkg: {name: 'workspace2mqtt', version: '0.0.0'},
        config: {name: 'workspace', mqttUrl: 'mqtt://fake', jsonPayloads: true, haDiscovery: false, statsInterval: 0},
        log: {...log, warn: (...m) => warnings.push(m.join(' '))},
        onSet: (...args) => onSet(...args),
        onMqttConnect: () => bridge?.onMqttConnect(),
        mqttConnect: () => client,
    });
    const use = (b) => {
        bridge = b;
        onSet = withResult(adapter, (parts, value) => b.handleSet(parts, value), {
            timeoutMs,
            who: (parts) => (parts[0] === 'calendar' ? 'Google Calendar' : 'the mailbox'),
        });
    };
    const results = () => client.published.filter(([topic]) => topic.startsWith('workspace/result/'));
    const send = (path, payload) =>
        client.emit('message', `workspace/set/${path}`, Buffer.from(JSON.stringify(payload)));
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    return {client, adapter, warnings, use, results, send, settle};
}

test('every command gets one result: done, or not done with the reason', async () => {
    const w = wired();
    const mail = new FakeFeed({address: 'a@b.c'});
    mail.markSeen = async (uids) => {
        if (uids.includes(9)) throw new Error('the mailbox did not take the read mark for uid 9\nsecond line');
        return uids;
    };
    w.use(new WorkspaceBridge({adapter: w.adapter, mail}));
    w.adapter.start();
    w.client.emit('connect');
    const before = Date.now();

    w.send('mail/seen', {uids: [4]});
    w.send('mail/seen', {uids: [9]});
    w.send('calendar/refresh', 1);
    w.send('nope/at/all', 1);
    await w.settle();
    const results = w.results();
    assert.deepEqual(
        results.map(([topic, r]) => [topic, r.ok, r.error]),
        [
            ['workspace/result/mail/seen', true, undefined],
            ['workspace/result/mail/seen', false, 'the mailbox did not take the read mark for uid 9'],
            ['workspace/result/calendar/refresh', false, 'no calendar feed'],
            ['workspace/result/nope/at/all', false, 'unknown command nope/at/all'],
        ],
    );
    for (const [, r] of results) assert.ok(r.ts >= before && r.ts <= Date.now(), 'ts is the time it settled');
    assert.deepEqual(Object.keys(results[0][1]).sort(), ['ok', 'ts']);
    // The line in the log stays.
    assert.equal(w.warnings.filter((l) => /set mail\/seen failed: the mailbox did not take/.test(l)).length, 1);
});

test('a command that does not settle is answered once, with what did not answer; what comes later goes to the log', async () => {
    const w = wired({timeoutMs: 20});
    const mail = new FakeFeed({address: 'a@b.c'});
    let finish;
    mail.markSeen = () => new Promise((resolve) => (finish = resolve));
    const calendar = new FakeFeed({calendars: []});
    calendar.refresh = () => new Promise(() => {});
    w.use(new WorkspaceBridge({adapter: w.adapter, mail, calendar}));
    w.adapter.start();
    w.client.emit('connect');

    w.send('mail/seen', {uids: [4]});
    w.send('calendar/refresh', 1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(
        w.results().map(([topic, r]) => [topic, r.ok, r.error]),
        [
            ['workspace/result/mail/seen', false, 'no answer from the mailbox within 0.02 s'],
            ['workspace/result/calendar/refresh', false, 'no answer from Google Calendar within 0.02 s'],
        ],
    );
    finish([4]);
    await w.settle();
    assert.equal(w.results().length, 2, 'not a second result');
    assert.ok(w.warnings.some((l) => /set mail\/seen was done after its result said: no answer/.test(l)));
});

test('a feed that is asked for and cannot run is shown offline with the reason, and answers commands with it', async () => {
    const w = wired();
    const calendar = new FakeFeed({calendars: []});
    const why = 'the mail feed is not started: --mail-password is missing (given: --mail-address)';
    const bridge = new WorkspaceBridge({adapter: w.adapter, calendar, broken: {mail: why}});
    w.use(bridge);
    w.adapter.start();
    bridge.start();
    w.client.emit('connect');
    calendar.emit('online');
    const retained = new Map(w.client.published.map(([topic, payload]) => [topic, payload]));
    assert.equal(retained.get('workspace/status/mail/online'), false);
    assert.equal(retained.get('workspace/status/mail/error'), why);
    assert.equal(
        w.client.published.findLast(([topic]) => topic === 'workspace/connected')[1],
        1,
        'not every feed is online',
    );

    w.send('mail/check', 1);
    await w.settle();
    assert.deepEqual(
        w.results().map(([, r]) => [r.ok, r.error]),
        [[false, why]],
    );
});

test('a feed this run does not have: what an earlier run left of it is taken away at every connect', async () => {
    const w = wired();
    const calendar = new FakeFeed({calendars: []});
    const bridge = new WorkspaceBridge({adapter: w.adapter, calendar});
    w.use(bridge);
    w.adapter.start();
    bridge.start();
    w.client.raw = [];
    w.client.publish = (topic, payload, options) => w.client.raw.push([topic, payload, options]);
    w.client.emit('connect');
    const cleared = w.client.raw.filter(([, payload]) => payload === '');
    assert.deepEqual(cleared, [
        ['workspace/status/mail/online', '', {retain: true}],
        ['workspace/status/mail/error', '', {retain: true}],
    ]);
    assert.ok(!w.client.raw.some(([topic, payload]) => topic === 'workspace/status/calendar/online' && payload === ''));
});

test('the reason a reader looks for stays: "token refused" and "login rejected" are not overwritten by the offline that follows', async () => {
    const adapter = fakeAdapter();
    const calendar = new CalendarFeed({
        oauth: {client_id: 'i', client_secret: 's', refresh_token: 'r'},
        calendars: [{key: 'agent', id: 'primary'}],
        store: new MemoryStore(),
        log,
        fetch: async () => new Response(JSON.stringify({error: 'invalid_grant'}), {status: 400}),
    });
    const refused = Object.assign(new Error('Command failed'), {
        authenticationFailed: true,
        responseStatus: 'NO',
        responseText: 'Invalid credentials (Failure)',
    });
    const imap = Object.assign(new EventEmitter(), {
        connect: async () => {
            throw refused;
        },
        close() {},
    });
    const mail = new MailFeed({address: 'a@b.c', store: new MemoryStore(), log, createClient: () => imap});
    const bridge = new WorkspaceBridge({adapter, mail, calendar});
    try {
        bridge.start();
        await calendar.inFlight;
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(
            adapter.status.get('calendar/error'),
            'token refused: Google refused the refresh token (invalid_grant)',
        );
        assert.equal(adapter.status.get('calendar/online'), false);
        assert.equal(adapter.status.get('mail/error'), 'login rejected: Invalid credentials (Failure)');
        assert.equal(adapter.status.get('mail/online'), false);
    } finally {
        await bridge.stop();
    }
});
