/**
 * Which feeds a configuration asks for. A set of credentials that is only partly given is a
 * mistake, not "off": that feed is asked for and cannot run, and that has to show.
 */

const SETS = {
    mail: {mailAddress: '--mail-address', mailPassword: '--mail-password'},
    calendar: {
        googleClientId: '--google-client-id',
        googleClientSecret: '--google-client-secret',
        googleRefreshToken: '--google-refresh-token',
    },
};

/**
 * @param {object} config the parsed options
 * @returns {{mail: {wanted: boolean, problem: string|null}, calendar: {wanted: boolean, problem: string|null}}}
 */
export function wantedFeeds(config) {
    const out = {};
    for (const [feed, options] of Object.entries(SETS)) {
        const flags = Object.entries(options);
        const given = flags.filter(([key]) => config[key]).map(([, flag]) => flag);
        const missing = flags.filter(([key]) => !config[key]).map(([, flag]) => flag);
        out[feed] = {
            wanted: given.length > 0,
            problem:
                given.length > 0 && missing.length > 0
                    ? `${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} missing (given: ${given.join(', ')})`
                    : null,
        };
    }
    return out;
}
