import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';

import {createAdapter, parsePayload} from 'mqtt-interfaces-core';
import {WorkspaceBridge} from '../lib/bridge.js';
import {CalendarFeed} from '../lib/calendar.js';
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
    }
    async poll() {
        this.calls.push('poll');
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
    assert.deepEqual(calendar.calls, ['start', 'poll']);
    await assert.rejects(bridge.handleSet(['nope'], 1), /unknown command/);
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
    assert.deepEqual(mail.calls, ['start', 'check']);
    assert.deepEqual(calendar.calls, ['start', 'unattended']);

    // A mail check that fails then is said.
    mail.checkNew = async () => {
        throw new Error('imap gone');
    };
    bridge.onMqttConnect();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(warnings, ['mail check after the mqtt connect: imap gone']);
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
                : new Response(JSON.stringify({items: google.primary})),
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
