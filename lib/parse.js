/**
 * A raw RFC 5322 message as a plain object: who sent it, to whom, what it says, and whether the
 * sender's domain authentication passed (as the receiving server reports it). Who the sender is
 * to the household is not decided here; that is the consumer's.
 */

import {simpleParser} from 'mailparser';

/** DMARC first, then DKIM or SPF, from the Authentication-Results header the receiving server added. */
export function authResult(headerValues) {
    const text = headerValues.map(String).join(' ').toLowerCase();
    if (!text) return 'none';
    if (/dmarc=pass/.test(text)) return 'pass';
    if (/dmarc=fail/.test(text)) return 'fail';
    if (/dkim=pass/.test(text) || /spf=pass/.test(text)) return 'pass';
    if (/dkim=fail/.test(text) && /spf=(fail|softfail)/.test(text)) return 'fail';
    return 'none';
}

/** The text of an HTML-only message, crudely: enough to read it. */
export function htmlToText(html) {
    return String(html)
        .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
        .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function addressList(field) {
    if (!field) return [];
    const list = Array.isArray(field) ? field : [field];
    return list
        .flatMap((a) => a.value)
        .map((v) => (v.name ? `${v.name} <${v.address ?? ''}>` : (v.address ?? '')))
        .filter(Boolean);
}

/** Gmail's X-GM-MSGID (decimal) is the Gmail API message id in hex. */
export function gmailId(emailId) {
    if (emailId === undefined || emailId === null || emailId === '') return null;
    const text = String(emailId).trim();
    // X-GM-MSGID is a decimal number; an id of another form comes from a server that is not Gmail.
    return /^\d+$/.test(text) ? BigInt(text).toString(16) : null;
}

/**
 * @param {Buffer|string} source the raw message
 * @param {object} meta {uid, emailId, threadId} from the IMAP fetch
 * @param {number} maxChars body cut-off
 */
export async function parseMessage(source, {uid, emailId, threadId} = {}, maxChars = 20000) {
    const parsed = await simpleParser(source);
    const raw = parsed.headers.get('authentication-results');
    const text = parsed.text || (typeof parsed.html === 'string' ? htmlToText(parsed.html) : '');
    const references = parsed.references
        ? Array.isArray(parsed.references)
            ? parsed.references
            : [parsed.references]
        : [];
    return {
        uid: uid ?? null,
        gmail_id: gmailId(emailId),
        gmail_thread_id: gmailId(threadId),
        message_id: parsed.messageId ?? null,
        date: parsed.date ? parsed.date.toISOString() : null,
        from: addressList(parsed.from)[0] ?? null,
        from_address: parsed.from?.value?.[0]?.address?.toLowerCase() ?? null,
        auth: authResult(Array.isArray(raw) ? raw : raw ? [raw] : []),
        to: addressList(parsed.to),
        cc: addressList(parsed.cc),
        reply_to: addressList(parsed.replyTo)[0] ?? null,
        subject: parsed.subject ?? '(no subject)',
        in_reply_to: parsed.inReplyTo ?? null,
        references,
        text: text.slice(0, maxChars),
        truncated: text.length > maxChars,
        attachments: (parsed.attachments ?? []).map((a) => ({
            filename: a.filename ?? null,
            content_type: a.contentType,
            size: a.size,
        })),
    };
}

/**
 * What is passed on for a message that could not be parsed: the consumer still hears that it came
 * and can open it by its id. The shape of a parsed message, empty, with the reason in `parse_error`.
 */
export function unreadMessage({uid, emailId, threadId} = {}, error) {
    return {
        uid: uid ?? null,
        gmail_id: gmailId(emailId),
        gmail_thread_id: gmailId(threadId),
        message_id: null,
        date: null,
        from: null,
        from_address: null,
        auth: 'none',
        to: [],
        cc: [],
        reply_to: null,
        subject: '(message could not be read)',
        in_reply_to: null,
        references: [],
        text: '',
        truncated: false,
        attachments: [],
        parse_error: String(error),
    };
}
