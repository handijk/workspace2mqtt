# Changelog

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
