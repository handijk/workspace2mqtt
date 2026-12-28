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
import {FileStore} from './lib/store.js';

handleInstall(config);

let bridge = null;
const store = new FileStore(config.dataDir);
const calendars = parseCalendars(config.calendars);
const withMail = Boolean(config.mailAddress && config.mailPassword);
const withCalendar = Boolean(config.googleClientId && config.googleClientSecret && config.googleRefreshToken);

const adapter = createAdapter({
    pkg,
    config,
    deviceLabel: 'account',
    info: () => ({
        mail: withMail ? config.mailAddress : null,
        calendars: withCalendar ? calendars.map((c) => c.key) : [],
    }),
    onSet: (parts, value) => bridge.handleSet(parts, value),
    onMqttConnect: () => bridge.onMqttConnect(),
    onShutdown: () => bridge.stop(),
});

if (!withMail && !withCalendar) {
    adapter.log.error(
        'nothing to do: give --mail-address and --mail-password, and/or --google-client-id, --google-client-secret and --google-refresh-token',
    );
}

const mail = withMail
    ? new MailFeed({
          address: config.mailAddress,
          store,
          log: adapter.log,
          recent: config.mailRecent,
          maxChars: config.mailBodyChars,
          checkMs: config.mailCheckInterval * 1000,
          createClient: () =>
              new ImapFlow({
                  host: config.imapHost,
                  port: config.imapPort,
                  secure: true,
                  auth: {user: config.mailAddress, pass: String(config.mailPassword).replace(/\s+/g, '')},
                  logger: false,
                  // Gmail ends IDLE after ~29 min; re-issue it well before that.
                  maxIdleTime: 10 * 60 * 1000,
              }),
      })
    : null;

const calendar = withCalendar
    ? new CalendarFeed({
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
      })
    : null;

bridge = new WorkspaceBridge({adapter, mail, calendar});
adapter.start();
bridge.start();
