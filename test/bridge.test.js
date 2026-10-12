import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';

import {WorkspaceBridge} from '../lib/bridge.js';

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
