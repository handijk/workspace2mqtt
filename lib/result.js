/**
 * The answer to a command. mqtt-interfaces-core hands a `set` to the handler and writes one warn
 * when it fails; whoever sent the command hears nothing either way. So every command on
 * `<name>/set/<path>` gets exactly one message on `<name>/result/<path>` once it has settled:
 * `{ok: true, ts}` or `{ok: false, error, ts}`, not retained. A command that does not settle in
 * time is answered too; what it still does after that goes to the log.
 */

// A STORE, a check for new mail and a calendar read answer in a second or two. 30 s is past any
// slow answer worth waiting for and inside what the sender of a command waits for it.
export const RESULT_TIMEOUT_MS = 30_000;

const LATE = Symbol('late');

const oneLine = (err) => String(err instanceof Error ? err.message : err).split('\n')[0];

/**
 * @param {object} adapter the core adapter (publish, topic, log)
 * @param {(parts: string[], value: unknown, topic: string, raw: string) => unknown} handler
 * @param {object} [o]
 * @param {number} [o.timeoutMs]
 * @param {(parts: string[]) => string} [o.who] what a command waits for, for "no answer from …"
 * @returns the `onSet` for the adapter; it still rejects on a failure, so the adapter's warn stays
 */
export function withResult(adapter, handler, {timeoutMs = RESULT_TIMEOUT_MS, who = () => 'the account'} = {}) {
    return async (parts, value, topic, raw) => {
        const what = parts.join('/');
        const answer = (result) => adapter.publish(adapter.topic('result', ...parts), {...result, ts: Date.now()});
        let timer;
        const late = new Promise((resolve) => {
            timer = setTimeout(() => resolve(LATE), timeoutMs);
            timer.unref?.();
        });
        const run = (async () => handler(parts, value, topic, raw))();
        const settled = run.then(
            () => ({ok: true}),
            (err) => ({ok: false, err}),
        );
        const first = await Promise.race([settled, late]);
        clearTimeout(timer);
        if (first === LATE) {
            const error = `no answer from ${who(parts)} within ${timeoutMs / 1000} s`;
            answer({ok: false, error});
            settled.then((end) =>
                adapter.log.warn(
                    end.ok
                        ? `set ${what} was done after its result said: ${error}`
                        : `set ${what} failed after its result said: ${error}: ${oneLine(end.err)}`,
                ),
            );
            throw new Error(error);
        }
        if (first.ok) {
            answer({ok: true});
            return;
        }
        answer({ok: false, error: oneLine(first.err)});
        throw first.err;
    };
}
