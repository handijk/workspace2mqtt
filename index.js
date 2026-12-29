#!/usr/bin/env node
/**
 * workspace2mqtt — a Google Workspace (or Gmail) account to MQTT: new mail the moment it arrives
 * (IMAP IDLE) and the changes in its calendars (polled), as items and events. Reading, writing
 * and searching the account is left to the tools made for it (an MCP server, the API); this is
 * what wakes a consumer up.
 */

import {ImapFlow} from 'imapflow';
import {createAdapter} from 'mqtt-interfaces-core';
import config from './config.js';
import pkg from './package.json' with {type: 'json'};
import {handle as handleInstall} from './lib/install.js';
import {MailFeed} from './lib/mail.js';
import {CalendarFeed, parseCalendars} from './lib/calendar.js';
import {WorkspaceBridge} from './lib/bridge.js';
import {wantedFeeds} from './lib/feeds.js';
import {withResult} from './lib/result.js';
import {FileStore} from './lib/store.js';

handleInstall(config);

let bridge = null;
let answered = null;
const store = new FileStore(config.dataDir);
const calendars = parseCalendars(config.calendars);
const want = wantedFeeds(config);

const adapter = createAdapter({
    pkg,
    config,
    deviceLabel: 'account',
    info: () => ({
        mail: mail ? config.mailAddress : null,
        calendars: calendar ? calendars.map((c) => c.key) : [],
    }),
    onSet: (...args) => answered(...args),
    onMqttConnect: () => bridge.onMqttConnect(),
    onShutdown: () => bridge.stop(),
});

if (!want.mail.wanted && !want.calendar.wanted) {
    // Up with nothing to do reads as "running" to whoever looks at `connected`.
    adapter.log.error(
        'nothing to do: give --mail-address and --mail-password, and/or --google-client-id, --google-client-secret and --google-refresh-token',
    );
    process.exit(1);
}

/**
 * A feed that is asked for and cannot be built (half its credentials, stored state that cannot be
 * read) is not left out: the bridge shows it offline with this reason.
 */
const broken = {};
function feed(name, make) {
    if (!want[name].wanted) return null;
    try {
        if (want[name].problem) throw new Error(want[name].problem);
        return make();
    } catch (err) {
        broken[name] = `the ${name} feed is not started: ${err.message}`;
        adapter.log.error(broken[name]);
        return null;
    }
}

const mail = feed(
    'mail',
    () =>
        new MailFeed({
            address: config.mailAddress,
            store,
            log: adapter.log,
            recent: config.mailRecent,
            maxChars: config.mailBodyChars,
            checkMs: config.mailCheckInterval * 1000,
            createClient: (logger) =>
                new ImapFlow({
                    host: config.imapHost,
                    port: config.imapPort,
                    secure: true,
                    auth: {user: config.mailAddress, pass: String(config.mailPassword).replace(/\s+/g, '')},
                    // Only warnings and errors: imapflow reports a failed command nowhere else.
                    logger,
                    // Gmail ends IDLE after ~29 min; re-issue it well before that.
                    maxIdleTime: 10 * 60 * 1000,
                }),
        }),
);

const calendar = feed(
    'calendar',
    () =>
        new CalendarFeed({
            oauth: {
                client_id: config.googleClientId,
                client_secret: config.googleClientSecret,
                refresh_token: config.googleRefreshToken,
            },
            calendars,
            store,
            log: adapter.log,
            horizonDays: config.calendarHorizon,
            pollMs: config.calendarPollInterval * 1000,
        }),
);

bridge = new WorkspaceBridge({adapter, mail, calendar, broken});
answered = withResult(adapter, (parts, value) => bridge.handleSet(parts, value), {
    who: (parts) => (parts[0] === 'calendar' ? 'Google Calendar' : 'the mailbox'),
});
adapter.start();
bridge.start();
