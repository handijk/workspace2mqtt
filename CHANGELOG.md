# Changelog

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
