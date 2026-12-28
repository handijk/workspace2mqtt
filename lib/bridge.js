/**
 * The bridge: the feeds as items. Mail: `status/mail/inbox` (retained summary),
 * `status/mail/message` (one non-retained event per new message), `status/mail/online`.
 * Calendar: `status/calendar/<key>` (retained upcoming events), `status/calendar/change`
 * (non-retained), `status/calendar/online`. Commands: `set/mail/seen` ({uids, seen}),
 * `set/mail/check`, `set/calendar/refresh`. MQTT only through the adapter, so a test runs it
 * with fakes.
 *
 * The events are not retained, so one published while MQTT is away is gone. The feeds therefore
 * hold a message or a change (cursor and snapshot stay) while the adapter has no connection,
 * and are asked for what they held when it is back.
 */

export class WorkspaceBridge {
    constructor({adapter, mail = null, calendar = null}) {
        this.adapter = adapter;
        this.log = adapter.log;
        this.mail = mail;
        this.calendar = calendar;
        this.state = {mail: mail ? false : null, calendar: calendar ? false : null};
    }

    start() {
        const {adapter, mail, calendar} = this;
        const deliverable = () => adapter.mqttConnected;
        if (mail) {
            mail.deliverable = deliverable;
            adapter.pubStatus('mail/online', false);
            adapter.pubStatus('mail/address', mail.address);
            mail.on('message', (m) => adapter.pubStatus('mail/message', m, {retain: false}));
            mail.on('inbox', (s) => adapter.pubStatus('mail/inbox', s));
            mail.on('online', () => this.set('mail', true));
            mail.on('offline', (why) => this.set('mail', false, why));
            mail.on('auth-failed', (why) => adapter.pubStatus('mail/error', `login rejected: ${why}`));
            mail.start();
        }
        if (calendar) {
            calendar.deliverable = deliverable;
            adapter.pubStatus('calendar/online', false);
            adapter.pubStatus(
                'calendar/calendars',
                calendar.calendars.map((c) => ({key: c.key, id: c.id})),
            );
            calendar.on('calendar', (c) => adapter.pubStatus(`calendar/${c.key}`, c));
            calendar.on('change', (c) => adapter.pubStatus('calendar/change', c, {retain: false}));
            calendar.on('online', () => this.set('calendar', true));
            calendar.on('offline', (why) => this.set('calendar', false, why));
            calendar.on('auth-failed', (why) => adapter.pubStatus('calendar/error', `token refused: ${why}`));
            calendar.start();
        }
        this.updateConnected();
    }

    /** MQTT is up (again): have the feeds produce what they held while nobody could take it. */
    onMqttConnect() {
        this.mail
            ?.checkNew()
            .catch((err) => this.log.warn(`mail check after the mqtt connect: ${err?.message ?? err}`));
        this.calendar?.pollUnattended();
    }

    set(feed, online, why) {
        this.state[feed] = online;
        this.adapter.pubStatus(`${feed}/online`, online);
        if (online) this.adapter.pubStatus(`${feed}/error`, '');
        else if (why) this.adapter.pubStatus(`${feed}/error`, String(why));
        this.updateConnected();
    }

    /** Connected (2) only when every configured feed is online. */
    updateConnected() {
        const feeds = Object.values(this.state).filter((v) => v !== null);
        this.adapter.setDeviceConnected(feeds.length > 0 && feeds.every(Boolean));
    }

    async handleSet(parts, value) {
        const what = parts.join('/');
        if (what === 'mail/seen') {
            if (!this.mail) throw new Error('no mail feed');
            const v = value && typeof value === 'object' ? value : {uids: value};
            const uids = await this.mail.markSeen(v.uids, v.seen !== false);
            this.log.info(`marked ${uids.join(',')} ${v.seen === false ? 'unread' : 'read'}`);
            return;
        }
        if (what === 'mail/check') {
            if (!this.mail) throw new Error('no mail feed');
            await this.mail.checkNew();
            return;
        }
        if (what === 'calendar/refresh') {
            if (!this.calendar) throw new Error('no calendar feed');
            await this.calendar.poll();
            return;
        }
        throw new Error(`unknown command ${what}`);
    }

    async stop() {
        await this.mail?.stop();
        this.calendar?.stop();
    }
}
