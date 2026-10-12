import {test} from 'node:test';
import assert from 'node:assert/strict';

import {authResult, gmailId, htmlToText, parseMessage} from '../lib/parse.js';

test('domain authentication from the receiving server', () => {
    assert.equal(authResult(['mx.google.com; dkim=pass; spf=pass; dmarc=pass (p=NONE)']), 'pass');
    assert.equal(authResult(['mx.google.com; dkim=pass; dmarc=fail']), 'fail');
    assert.equal(authResult(['mx.google.com; dkim=fail; spf=softfail']), 'fail');
    assert.equal(authResult(['mx.google.com; spf=neutral']), 'none');
    assert.equal(authResult([]), 'none');
});

test('the Gmail API id is the hex of X-GM-MSGID', () => {
    assert.equal(gmailId('1780000000000000000'), 1780000000000000000n.toString(16));
    assert.equal(gmailId(undefined), null);
    assert.equal(gmailId('not a number'), null);
});

test('html-only mail is readable', () => {
    assert.equal(htmlToText('<style>x{}</style><p>Hi&nbsp;there</p><p>A &amp; B</p>'), 'Hi there\nA & B');
});

test('a raw message as an object', async () => {
    const raw = [
        'Authentication-Results: mx.google.com; dkim=pass; dmarc=pass',
        'Message-ID: <abc@example.com>',
        'References: <first@example.com>',
        'In-Reply-To: <first@example.com>',
        'From: Han Dijk <Han@Example.com>',
        'To: Rikkie <rikkie@handijk.nl>',
        'Subject: Dishwasher',
        'Date: Sun, 11 Oct 2026 09:00:00 +0200',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'It is broken again.',
    ].join('\r\n');
    const m = await parseMessage(raw, {uid: 42, emailId: '255', threadId: '16'}, 10);
    assert.equal(m.uid, 42);
    assert.equal(m.gmail_id, 'ff');
    assert.equal(m.gmail_thread_id, '10');
    assert.equal(m.from_address, 'han@example.com');
    assert.equal(m.from, 'Han Dijk <Han@Example.com>');
    assert.equal(m.auth, 'pass');
    assert.equal(m.subject, 'Dishwasher');
    assert.equal(m.message_id, '<abc@example.com>');
    assert.deepEqual(m.references, ['<first@example.com>']);
    assert.equal(m.text, 'It is brok');
    assert.equal(m.truncated, true);
    assert.equal(m.date, '2026-10-11T07:00:00.000Z');
});
