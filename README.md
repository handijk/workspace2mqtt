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
| `workspace/status/mail/online`        | yes      | connected to the mailbox, and the last check for new mail worked                                                                                                                      |
| `workspace/status/mail/error`         | yes      | why it is not: the connection, `the mail check failed: …`, `login rejected: …` (which stops retrying), or `the mail feed is not started: …`                                           |
| `workspace/status/calendar/<key>`     | yes      | `{key, id, horizon_days, events: [...]}`, the upcoming events of that calendar                                                                                                        |
| `workspace/status/calendar/change`    | no       | `{type: created \| updated \| cancelled, event, first_run}`                                                                                                                           |
| `workspace/status/calendar/calendars` | yes      | the followed calendars                                                                                                                                                                |
| `workspace/status/calendar/online`    | yes      | the last poll read every followed calendar                                                                                                                                            |
| `workspace/status/calendar/error`     | yes      | why it did not: the calendars that could not be read, `the calendar poll failed: …`, `token refused: …` (which stops the feed), or `the calendar feed is not started: …`              |
| `workspace/result/<command>`          | no       | the answer to `workspace/set/<command>`: `{"ok": true, "ts": …}` or `{"ok": false, "error": "…", "ts": …}`, see Commands                                                              |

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
  The same holds for mail: a message is published before the cursor moves past it. While the
  cursor cannot be stored, `mail/online` is false with the reason and no further message is
  passed on, so a restart repeats at most that one.
- A feed is online only while it does all of its work. A check for new mail that failed, or one
  calendar of several that could not be read, takes the feed offline with the reason until the
  next check or poll works; the calendars that could be read are still published. A feed that is
  online and silent has nothing new.
- A message that cannot be parsed is still passed on, as a `mail/message` with empty content, the
  subject `(message could not be read)` and the reason in `parse_error`; `gmail_id` opens it.
- When the mailbox is rebuilt (its UIDVALIDITY changes), mail that came since the last check
  cannot be told from old mail and is not passed on. That check counts as failed, so it shows in
  `mail/online` and `mail/error` until the next one.

Commands:

| Topic                            | Payload                                       | `ok: true` in the result means                                                          |
| -------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------- |
| `workspace/set/mail/seen`        | `{"uids": [4, 5], "seen": true}` (or `false`) | the mailbox took the mark for those uids; the `mail/inbox` that follows shows the flags |
| `workspace/set/mail/check`       | anything: look for new mail now               | the check ran: what was new is published, `mail/inbox` is current                       |
| `workspace/set/calendar/refresh` | anything: read the calendars now              | every followed calendar was read just now; changes and `calendar/<key>` are published   |

Every command gets exactly one answer on `workspace/result/<command>` (the same path, `set`
replaced by `result`), not retained, once it has settled:

```json
{"ok": true, "ts": 1798545600000}
{"ok": false, "error": "not connected to the mailbox", "ts": 1798545600000}
```

`error` is one line saying why: the mailbox or Google refused it or could not be reached, a uid
that is none, an unknown command, a feed that is not configured. A command that has not settled
after 30 s is answered with `no answer from the mailbox within 30 s` (or `from Google Calendar`);
what it still does after that is in the log. The log line of a failed command stays.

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
systemd service. Either feed can be left out, by giving none of its credentials:

- With no feed asked for at all, the process says so and exits 1.
- A feed with only part of its credentials, or whose stored cursor or snapshot in `--data-dir`
  cannot be read, is not started. The process stays up and shows it: `<feed>/online` false and
  the reason in `<feed>/error`. A cursor that cannot be read is never taken for a first start,
  which would skip mail or announce every event again.
- For a feed that is left out, the retained `<feed>/online` and `<feed>/error` of an earlier run
  that had it are cleared.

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
