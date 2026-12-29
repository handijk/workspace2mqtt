/**
 * The program itself, on the wire: index.js started as in the container, against an MQTT broker
 * on a local socket. What the other tests show per class is here what a subscriber gets.
 */

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import mqttPacket from 'mqtt-packet';

/** As much of a broker as one client needs: it takes what is published and can publish to it. */
async function broker() {
    const b = {published: [], subscribed: [], sockets: new Set(), watchers: new Set()};
    const server = net.createServer((socket) => {
        b.sockets.add(socket);
        socket.on('error', () => undefined); // expected: the client's end when it is killed
        socket.on('close', () => b.sockets.delete(socket));
        const parser = mqttPacket.parser({protocolVersion: 4});
        const send = (packet) => socket.write(mqttPacket.generate(packet));
        parser.on('packet', (p) => {
            if (p.cmd === 'connect') send({cmd: 'connack', returnCode: 0, sessionPresent: false});
            if (p.cmd === 'pingreq') send({cmd: 'pingresp'});
            if (p.cmd === 'subscribe') {
                b.subscribed.push(...p.subscriptions.map((s) => s.topic));
                send({cmd: 'suback', messageId: p.messageId, granted: p.subscriptions.map((s) => s.qos)});
            }
            if (p.cmd === 'publish') {
                if (p.qos === 1) send({cmd: 'puback', messageId: p.messageId});
                b.published.push({topic: p.topic, payload: p.payload.toString(), retain: p.retain});
            }
            for (const look of b.watchers) look();
        });
        socket.on('data', (chunk) => parser.parse(chunk));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    b.url = `mqtt://127.0.0.1:${server.address().port}`;
    b.send = (topic, payload) => {
        const packet = {cmd: 'publish', topic, payload: JSON.stringify(payload), qos: 0, retain: false, dup: false};
        for (const socket of b.sockets) socket.write(mqttPacket.generate(packet));
    };
    /** Resolves once `ready()` holds; 15 s is far past a process start on a loaded machine. */
    b.until = (what, ready) =>
        new Promise((resolve, reject) => {
            const look = () => {
                if (!ready()) return;
                clearTimeout(timer);
                b.watchers.delete(look);
                resolve();
            };
            const timer = setTimeout(() => {
                b.watchers.delete(look);
                reject(new Error(`${what}: not within 15 s; published: ${JSON.stringify(b.published)}`));
            }, 15_000);
            b.watchers.add(look);
            look();
        });
    b.last = (topic) => b.published.findLast((m) => m.topic === topic);
    b.close = () => {
        for (const socket of b.sockets) socket.destroy();
        server.close();
    };
    return b;
}

test('on the wire: a feed that cannot start is shown, a feed that is left out is cleared, and every command is answered once', async () => {
    const b = await broker();
    const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'index.js')], {
        env: {
            PATH: process.env.PATH,
            WORKSPACE2MQTT_MQTT_URL: b.url,
            WORKSPACE2MQTT_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'workspace2mqtt-wire-')),
            // Half the mail credentials; no calendar asked for.
            WORKSPACE2MQTT_MAIL_ADDRESS: 'a@b.c',
        },
        stdio: 'ignore',
    });
    const why = 'the mail feed is not started: --mail-password is missing (given: --mail-address)';
    try {
        await b.until('subscribed to the commands', () => b.subscribed.includes('workspace/set/#'));
        await b.until(
            'the feeds shown',
            () => b.last('workspace/status/mail/error') && b.last('workspace/status/calendar/error'),
        );
        assert.equal(JSON.parse(b.last('workspace/status/mail/online').payload).val, false);
        assert.equal(JSON.parse(b.last('workspace/status/mail/error').payload).val, why);
        assert.equal(b.last('workspace/status/mail/online').retain, true);
        assert.equal(b.last('workspace/connected').payload, '1', 'up, and not every feed online');
        for (const item of ['online', 'error']) {
            assert.deepEqual(
                b.last(`workspace/status/calendar/${item}`),
                {topic: `workspace/status/calendar/${item}`, payload: '', retain: true},
                'what an earlier run with a calendar feed left is taken away',
            );
        }

        const before = Date.now();
        b.send('workspace/set/mail/check', 1);
        b.send('workspace/set/calendar/refresh', 1);
        b.send('workspace/set/mail/seen', {uids: [4]});
        b.send('workspace/set/nope', 1);
        const results = () => b.published.filter((m) => m.topic.startsWith('workspace/result/'));
        await b.until('four results', () => results().length >= 4);
        // Time for a second answer to one of them, if there were one.
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.deepEqual(
            results().map((m) => [m.topic, m.retain, JSON.parse(m.payload).ok, JSON.parse(m.payload).error]),
            [
                ['workspace/result/mail/check', false, false, why],
                ['workspace/result/calendar/refresh', false, false, 'no calendar feed'],
                ['workspace/result/mail/seen', false, false, why],
                ['workspace/result/nope', false, false, 'unknown command nope'],
            ],
        );
        for (const m of results()) {
            const {ts} = JSON.parse(m.payload);
            assert.ok(ts >= before && ts <= Date.now(), 'ts is the time it settled');
        }
    } finally {
        child.kill('SIGKILL');
        b.close();
    }
});
