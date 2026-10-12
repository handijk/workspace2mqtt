import {parseConfig} from 'mqtt-interfaces-core';
import pkg from './package.json' with {type: 'json'};

export const OPTIONS = {
    'mail-address': {
        type: 'string',
        describe: 'the mailbox to watch (its IMAP login); without it there is no mail feed',
    },
    'mail-password': {
        type: 'string',
        describe: 'its IMAP password; for Google an app password of that account',
        secret: true,
    },
    'imap-host': {type: 'string', describe: 'IMAP server', default: 'imap.gmail.com'},
    'imap-port': {type: 'number', describe: 'IMAP port (TLS)', default: 993},
    'mail-recent': {
        type: 'number',
        describe: 'how many recent messages the retained mail/inbox item lists (headers only)',
        default: 20,
    },
    'mail-body-chars': {
        type: 'number',
        describe: 'body text cut-off in a mail/message event',
        default: 20000,
    },
    'mail-check-interval': {
        type: 'number',
        describe: 'seconds between safety checks for mail the IDLE connection might have missed',
        default: 300,
    },
    'google-client-id': {
        type: 'string',
        describe: 'OAuth client id (Desktop app) the refresh token was issued to; without it there is no calendar feed',
    },
    'google-client-secret': {type: 'string', describe: 'its client secret', secret: true},
    'google-refresh-token': {
        type: 'string',
        describe: 'refresh token with a calendar scope, obtained by logging in once as the account',
        secret: true,
    },
    calendars: {
        type: 'string',
        describe:
            'calendars to follow, as <key>=<calendar id>,... (the key becomes the topic level; "primary" is the account\'s own)',
        default: 'agent=primary',
    },
    'calendar-horizon': {type: 'number', describe: 'days ahead to publish events for', default: 14},
    'calendar-poll-interval': {type: 'number', describe: 'seconds between calendar reads', default: 300},
    'data-dir': {
        type: 'string',
        describe: 'where the mail cursor and the calendar snapshot are kept, so a restart replays nothing',
        default: './data',
    },
};

export default parseConfig({
    pkg,
    options: OPTIONS,
    defaults: {name: 'workspace'},
    examples: [
        [
            '$0 -u mqtt://broker --mail-address me@example.com --mail-password "app password"',
            'mail only, run in the foreground',
        ],
        [
            '$0 -u mqtt://broker --google-client-id ... --google-client-secret ... --google-refresh-token ... --calendars me=primary,family=abc@group.calendar.google.com',
            'calendars only',
        ],
    ],
});
