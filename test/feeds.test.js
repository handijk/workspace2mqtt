import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {wantedFeeds} from '../lib/feeds.js';

test('which feeds a configuration asks for; half a set of credentials is a problem, not "off"', () => {
    const mail = {mailAddress: 'a@b.c', mailPassword: 'p'};
    const google = {googleClientId: 'i', googleClientSecret: 's', googleRefreshToken: 'r'};
    assert.deepEqual(wantedFeeds({...mail, ...google}), {
        mail: {wanted: true, problem: null},
        calendar: {wanted: true, problem: null},
    });
    assert.deepEqual(wantedFeeds({...mail}), {
        mail: {wanted: true, problem: null},
        calendar: {wanted: false, problem: null},
    });
    assert.deepEqual(wantedFeeds({mailAddress: 'a@b.c', googleClientId: 'i'}), {
        mail: {wanted: true, problem: '--mail-password is missing (given: --mail-address)'},
        calendar: {
            wanted: true,
            problem: '--google-client-secret and --google-refresh-token are missing (given: --google-client-id)',
        },
    });
    assert.deepEqual(wantedFeeds({}), {
        mail: {wanted: false, problem: null},
        calendar: {wanted: false, problem: null},
    });
});

test('started with no feed asked for: one line and exit 1, not a process that looks like it runs', () => {
    const index = path.join(import.meta.dirname, '..', 'index.js');
    const run = spawnSync(process.execPath, [index], {
        env: {PATH: process.env.PATH},
        encoding: 'utf8',
        timeout: 20_000,
    });
    // A process that had to be stopped at the timeout also ends with a status.
    assert.equal(run.error, undefined, 'it ends by itself');
    assert.equal(run.status, 1);
    assert.match(run.stdout + run.stderr, /nothing to do: give --mail-address and --mail-password/);
});

test('a feed that is asked for and cannot be built is said, and the process stays up to show it', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace2mqtt-feeds-'));
    fs.writeFileSync(path.join(dataDir, 'mail-cursor.json'), '{"uid_validity": "7", "last_');
    const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'index.js')], {
        env: {
            PATH: process.env.PATH,
            // No broker there: the lines below come before any connection.
            WORKSPACE2MQTT_MQTT_URL: 'mqtt://127.0.0.1:1',
            WORKSPACE2MQTT_DATA_DIR: dataDir,
            // A stored cursor that cannot be read …
            WORKSPACE2MQTT_MAIL_ADDRESS: 'a@b.c',
            WORKSPACE2MQTT_MAIL_PASSWORD: 'p',
            // … and half the calendar's credentials.
            WORKSPACE2MQTT_GOOGLE_CLIENT_ID: 'i',
        },
    });
    let out = '';
    const wanted = [
        /the mail feed is not started: .*mail-cursor\.json is not JSON/,
        /the calendar feed is not started: --google-client-secret and --google-refresh-token are missing \(given: --google-client-id\)/,
    ];
    try {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`not said within 15 s:\n${out}`)), 15_000);
            const read = (chunk) => {
                out += chunk;
                if (wanted.every((line) => line.test(out))) {
                    clearTimeout(timer);
                    resolve();
                }
            };
            child.stdout.on('data', read);
            child.stderr.on('data', read);
            child.on('exit', (code) => reject(new Error(`exited with ${code}:\n${out}`)));
        });
        assert.equal(child.exitCode, null, 'still running');
    } finally {
        child.removeAllListeners('exit');
        child.kill('SIGKILL');
    }
});
