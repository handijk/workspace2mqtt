import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {FileStore} from '../lib/store.js';
import {MailFeed} from '../lib/mail.js';
import {CalendarFeed} from '../lib/calendar.js';

const log = {info() {}, warn() {}, debug() {}, error() {}};
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'workspace2mqtt-store-'));

test('the file store: the fallback for a key never stored, the value after a write', () => {
    const dir = path.join(tempDir(), 'not-made-yet');
    const store = new FileStore(dir);
    assert.equal(store.get('mail-cursor'), null);
    assert.deepEqual(store.get('calendar-snapshot', {}), {});
    store.set('mail-cursor', {uid_validity: '7', last_uid: 3});
    assert.deepEqual(store.get('mail-cursor'), {uid_validity: '7', last_uid: 3});
    assert.deepEqual(fs.readdirSync(dir), ['mail-cursor.json'], 'no temporary file left');
});

test('a stored file that cannot be read is a failure, not "never stored"', () => {
    const dir = tempDir();
    const store = new FileStore(dir);
    fs.writeFileSync(store.file('mail-cursor'), '{"uid_validity": "7", "last_');
    assert.throws(() => store.get('mail-cursor'), /mail-cursor\.json is not JSON/);
    // Unreadable for a reason that holds for root too: a directory where the file should be.
    fs.mkdirSync(store.file('calendar-snapshot'));
    assert.throws(() => store.get('calendar-snapshot', {}), /cannot read .*calendar-snapshot\.json: EISDIR/);

    // So a feed does not start from "nothing stored": skipping mail, or announcing every event again.
    assert.throws(
        () => new MailFeed({address: 'a@b.c', store, log, createClient: () => null}),
        /mail-cursor\.json is not JSON/,
    );
    assert.throws(
        () => new CalendarFeed({oauth: {}, calendars: [], store, log}),
        /cannot read .*calendar-snapshot\.json/,
    );
});

test('a data directory that takes no writes throws at the write', () => {
    // Holds for root too: the directory's parent is a file.
    const file = path.join(tempDir(), 'a-file');
    fs.writeFileSync(file, '');
    const store = new FileStore(path.join(file, 'data'));
    assert.throws(() => store.set('mail-cursor', {last_uid: 1}), /ENOTDIR/);
});
