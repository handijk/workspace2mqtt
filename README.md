# workspace2mqtt

Interface between a Google Workspace (or Gmail) account and MQTT, in the
[mqtt-smarthome](https://github.com/mqtt-smarthome/mqtt-smarthome) convention: **new mail the
moment it arrives** (IMAP IDLE) and **the changes in its calendars** (polled), as retained items
and events. It is the part that wakes a consumer up. Reading, searching and writing the account
is left to the tools made for that, such as a Workspace MCP server or the APIs themselves.

Built on [mqtt-interfaces-core](https://www.npmjs.com/package/mqtt-interfaces-core).

Both feeds are outbound connections only: no public address, no webhook, no Pub/Sub topic.

## Topics

With the default name `workspace`:

| Topic                                 | Retained | What                                                                                                                                                                                  |
| ------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace/connected`                 | yes      | `0` broker gone, `1` adapter up, `2` every configured feed online                                                                                                                     |
| `workspace/status/mail/inbox`         | yes      | `{address, total, unread, recent: [{uid, date, from, subject, seen}]}`                                                                                                                |
| `workspace/status/mail/message`       | no       | one per new message: `{uid, gmail_id, gmail_thread_id, message_id, date, from, from_address, auth, to, cc, reply_to, subject, in_reply_to, references, text, truncated, attachments}` |
| `workspace/status/mail/online`        | yes      | the IMAP connection is up                                                                                                                                                             |
| `workspace/status/mail/error`         | yes      | why it is not (a rejected login stops retrying)                                                                                                                                       |
| `workspace/status/calendar/<key>`     | yes      | `{key, id, horizon_days, events: [...]}`, the upcoming events of that calendar                                                                                                        |
| `workspace/status/calendar/change`    | no       | `{type: created \| updated \| cancelled, event, first_run}`                                                                                                                           |
| `workspace/status/calendar/calendars` | yes      | the followed calendars                                                                                                                                                                |
| `workspace/status/calendar/online`    | yes      | the last poll worked                                                                                                                                                                  |
| `workspace/status/calendar/error`     | yes      | why it did not (a refused token stops the feed)                                                                                                                                       |

Payloads are `{val, ts, lc}` JSON unless `--no-json-payloads`.

- `auth` is the sender's domain authentication as the receiving server reported it (`pass`,
  `fail`, `none`): enough for a consumer to tell a forged family address from the real one.
- `gmail_id` is the Gmail API message id of the same message (the hex of `X-GM-MSGID`), so a
  consumer can hand it to a Gmail API or MCP tool.
- The first start begins at the current end of the inbox and emits every event in the calendar
  horizon once, marked `first_run`. After that the cursor and the snapshot in `--data-dir` make a
  restart replay nothing and skip nothing.
- `mail/message` and `calendar/change` are events, not retained. While the broker is away a new
  message or a change is held (the cursor and the snapshot stay where they are) and published
  when the connection is back. A consumer that is not subscribed at that moment misses it.
- A calendar change is published before the snapshot moves past it. When the snapshot cannot be
  stored, `calendar/online` goes false with the reason, and a restart publishes that change again.

Commands:

| Topic                            | Payload                                       |
| -------------------------------- | --------------------------------------------- |
| `workspace/set/mail/seen`        | `{"uids": [4, 5], "seen": true}` (or `false`) |
| `workspace/set/mail/check`       | anything: look for new mail now               |
| `workspace/set/calendar/refresh` | anything: read the calendars now              |

## Access

- **Mail**: the account's IMAP login. For Google, an
  [app password](https://support.google.com/accounts/answer/185833) of that account: it opens
  only that mailbox, unlike a service account with domain-wide delegation, which opens every
  mailbox on the domain.
- **Calendar**: an OAuth client (type Desktop app) and a refresh token with a calendar scope,
  obtained by logging in once as the account. Calendars shared with the account can be
  followed; `primary` is its own.

## Run

```sh
docker run -d --name workspace2mqtt -v workspace-data:/data \
  -e WORKSPACE2MQTT_MQTT_URL=mqtt://broker \
  -e WORKSPACE2MQTT_MAIL_ADDRESS=me@example.com \
  -e WORKSPACE2MQTT_MAIL_PASSWORD='abcd efgh ijkl mnop' \
  -e WORKSPACE2MQTT_GOOGLE_CLIENT_ID=... \
  -e WORKSPACE2MQTT_GOOGLE_CLIENT_SECRET=... \
  -e WORKSPACE2MQTT_GOOGLE_REFRESH_TOKEN=... \
  -e WORKSPACE2MQTT_CALENDARS=me=primary,family=abc@group.calendar.google.com \
  ghcr.io/handijk/workspace2mqtt
```

or `npm install -g workspace2mqtt` and `workspace2mqtt --help`; `--install` sets it up as a
systemd service. Either feed can be left out.

| Option                                                                   | Default                         |                                                       |
| ------------------------------------------------------------------------ | ------------------------------- | ----------------------------------------------------- |
| `--mail-address`                                                         |                                 | the mailbox to watch                                  |
| `--mail-password`                                                        |                                 | its IMAP password (an app password for Google)        |
| `--imap-host`, `--imap-port`                                             | `imap.gmail.com`, 993           |                                                       |
| `--mail-recent`                                                          | 20                              | recent messages in `mail/inbox`                       |
| `--mail-body-chars`                                                      | 20000                           | body cut-off in `mail/message`                        |
| `--mail-check-interval`                                                  | 300                             | seconds between safety checks besides IDLE            |
| `--google-client-id`, `--google-client-secret`, `--google-refresh-token` |                                 | the calendar's OAuth access                           |
| `--calendars`                                                            | `agent=primary`                 | `<key>=<calendar id>,...`; the key is the topic level |
| `--calendar-horizon`                                                     | 14                              | days ahead                                            |
| `--calendar-poll-interval`                                               | 300                             | seconds between reads                                 |
| `--data-dir`                                                             | `./data` (`/data` in the image) | the cursor and the snapshot                           |

Plus the shared options of every mqtt-interfaces adapter (`--mqtt-url`, `--name`,
`--no-json-payloads`, `--verbosity`, ...); every option is also an environment variable
`WORKSPACE2MQTT_<OPTION>`.

## License

MIT
