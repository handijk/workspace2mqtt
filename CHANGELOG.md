# Changelog

## 0.2.0

### Added

- Every command gets an answer: one message on `<name>/result/<command>` (not retained) once it
  has settled, `{"ok": true, "ts"}` or `{"ok": false, "error", "ts"}`. Before, a failed command
  was one line in the log, and whoever sent it heard nothing. A command that does not settle
  within 30 s is answered with `no answer from … within 30 s`.
- A `mail/message` for a message that cannot be parsed: empty content and the reason in
  `parse_error`, where the message was skipped before.

### Changed

- `mail/online` is true while the mailbox is connected and the last check for new mail worked;
  it used to follow the connection alone. A check that fails (a fetch, the search for unread
  mail, a cursor that cannot be stored) is said and shown as `the mail check failed: …` until a
  check works again.
- `calendar/online` is true while the last poll read every followed calendar. One calendar that
  cannot be read (unshared, deleted) takes the feed offline and is named in `calendar/error`; the
  others are still published. Before, that was one line in the log.
- Started with no feed asked for, the process exits 1 instead of staying up with nothing to do.
- A feed with only part of its credentials is not left out silently: it is shown offline with
  what is missing. For a feed that is left out, the retained `online` and `error` of an earlier
  run are cleared.

### Fixed

- A connection that dropped during a catch-up skipped the mail that was not fetched yet: the
  library answers such a fetch with nothing instead of an error, and the cursor moved past it.
  The cursor now stays, and the reconnect passes the mail on.
- A login the server answered with "later" (`NO [UNAVAILABLE]`) was taken for a rejected login,
  which stops the feed for good. It is retried now.
- A stored cursor or snapshot that could not be read was taken for a first start: mail that came
  while the bridge was down was skipped, and every event in the horizon announced again. Only a
  file that is not there is a first start; anything else stops that feed, with the reason shown.
- While the mail cursor could not be stored, mail went out one message per check and all of it
  again after a restart. Now one message is out, the feed holds and says why, and goes on when
  the directory takes writes again.
- A refused STORE made `set/mail/seen` look done; a refused SEARCH published `unread: 0`. Both are
  failures now, with what the server said.
- `set/mail/seen` dropped uids that are none and marked the rest; it rejects them now.
- `set/mail/check` without a connection and `set/calendar/refresh` on a stopped or failing feed
  completed without doing anything; they fail with the reason now.
- A 200 from Google that is not an event list read as an empty calendar, announcing every known
  event as cancelled. It is a failed read now.
- The reason of a refused token (`token refused: …`) and of a rejected login was overwritten in
  `calendar/error` and `mail/error` by the offline state that follows it.
- A rebuilt mailbox (UIDVALIDITY changed) was a line in the log; that check now counts as failed.

## 0.1.1

### Fixed

- A new message or a calendar change that arrived while the MQTT connection was away was lost:
  the event is not retained, and the cursor and the snapshot moved past it. The feeds now hold
  it (cursor and snapshot stay) and publish it when the connection is back, also when a feed was
  up before the first connection.
- A calendar poll that failed outside a calendar read (the snapshot could not be stored, a stored
  file of the wrong shape) left no line, kept `calendar/online` true and never published the
  changes of that poll. The failure is now logged, `calendar/online` goes false with the reason
  in `calendar/error` (a changed reason too), and a change is published before the snapshot moves
  past it: a snapshot that cannot be stored costs a repeat after a restart, not a change.

## 0.1.0

### Added

- Mail feed: one IMAP connection kept open with IDLE; every new message once, oldest first, as a
  `mail/message` event with the sender's domain authentication and its Gmail API id; a retained
  `mail/inbox` summary; `set/mail/seen` and `set/mail/check`. The cursor survives restarts, the
  first start begins at the end of the inbox.
- Calendar feed: the followed calendars polled over the Calendar API with an OAuth refresh token,
  each as a retained `calendar/<key>` item of upcoming events and every difference as a
  `calendar/change` event (created, updated, cancelled); `set/calendar/refresh`. The snapshot
  survives restarts.
- Docker image (`ghcr.io/handijk/workspace2mqtt`), systemd installer (`--install`).
