const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const { isPublicAddress } = require('./validation');

const TIMEOUT_MS = 10 * 1000;

// Refuses private addresses when the connection is made, so that a webhook cannot reach internal
// services even if its DNS record changes after it was saved.
function publicLookup(hostname, options, callback) {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err);
        if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) return callback(new Error('The host is not public'));
        if (options.all) return callback(null, addresses);
        return callback(null, addresses[0].address, addresses[0].family);
    });
}

// Resolves to null when the receiver accepted the message, or to the reason it did not. The reason is
// shown to the user, so it names only the host: the rest of the address is a secret.
// Redirects are not followed, because they could lead to a private address.
function postJson(url, body, { lookup = publicLookup, timeoutMs = TIMEOUT_MS } = {}) {
    const target = new URL(url);
    const unreachable = `${target.host} could not be reached`;
    const address = target.hostname.replace(/^\[|\]$/g, '');
    // Node does not look up a host that is already an IP address.
    if (net.isIP(address) && !isPublicAddress(address)) return Promise.resolve(unreachable);
    return new Promise((resolve) => {
        const payload = Buffer.from(JSON.stringify(body));
        const request = (target.protocol === 'https:' ? https : http).request(target, {
            method: 'POST', agent: false, lookup, signal: AbortSignal.timeout(timeoutMs),
            headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length, 'User-Agent': 'SitePulse' },
        }, (response) => {
            const accepted = response.statusCode >= 200 && response.statusCode < 300;
            resolve(accepted ? null : `${target.host} answered with HTTP ${response.statusCode}`);
            request.destroy(); // Only the status matters.
        });
        request.on('error', (err) => resolve(err.name === 'AbortError' ? `${target.host} did not answer in time` : unreachable));
        request.end(payload);
    });
}

const DISCORD_HOSTS = ['discord.com', 'ptb.discord.com', 'canary.discord.com', 'discordapp.com'];
const SLACK_HOSTS = ['hooks.slack.com', 'hooks.slack-gov.com'];
const SUPPRESS_EMBEDS = 4;

// Slack and Discord expect their own formats. Page addresses come from the scanned site,
// so they must not be able to notify a whole channel. Any other receiver gets the full message.
function bodyFor(url, message) {
    const { hostname } = new URL(url);
    if (DISCORD_HOSTS.includes(hostname)) return { content: message.text, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS };
    if (SLACK_HOSTS.includes(hostname)) return { text: message.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') };
    return message;
}

module.exports = { postJson, publicLookup, bodyFor };
