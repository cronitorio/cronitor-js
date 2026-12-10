// Removes credentials from text before it leaves the process. The server removes the same shapes
// before it stores an event; here the value does not get that far.
//
// Every function reads its input with index scans or with patterns that have one way to match, so
// the time grows with the length of the text and with nothing else.

const FILTERED = '[Filtered]';
const MAX_NAME_LENGTH = 128;

// The names of lib/express.js for the fields of a request body.
const SENSITIVE_NAME_SUBSTRING_RE = /passw|passphrase|secret|token(?!izer)|(?:api|access|auth|signing|encryption|master|license|ingest|client|ssh|pass)_?key|jwt|bearer|session|sessid|csrf|xsrf|cookie|private|credential|credit_?card(?!_?(?:holder|brand|type|name|network|issuer))|cards?_?num(?:ber)?|cc_?num(?:ber)?|cvv|cvc|security_?code|social_?security|pincode/;
const SENSITIVE_NAME_TOKEN_RE = /(?:^|_)(?:pass|pwd|sess|pan|pin|ssn|otp|totp|card_no|cc_no|sso|saml)\d*(?:_|$)|^identity$|sid\d*(?:_|$)/;
// The names of lib/express.js for the parameters of a query string, where a bare "key" and "code"
// (the authorization code of an OAuth sign-in) are credentials, and the signature of a signed URL.
const QUERY_NAME_SUBSTRING_RE = /passw|passphrase|secret|token(?!izer)|key|identity|sso|saml|jwt|bearer|session|sessid|csrf|xsrf|cookie|private|credential|signature|credit_?card|cards?_?num(?:ber)?|cc_?num(?:ber)?|cvv|cvc|security_?code|social_?security|pincode/;
const QUERY_NAME_TOKEN_RE = /(?:^|_)(?:pass|pwd|sess|pan|pin|ssn|otp|totp|card_no|cc_no)\d*(?:_|$)|^code$|sid\d*(?:_|$)/;
// "TokenExpiredError: jwt expired" names a kind of error, not a field that holds a credential.
const NOT_A_FIELD_RE = /(?:error|exception|warning)$/;

const NAME_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-';
const BARE_VALUE_END = ' \t\r\n&\'">#,}';
const AUTHORITY_END = '/?# \t\r\n"\'<>';

// One or more blanks and then a run without blanks: each has one way to match.
const AUTH_SCHEME_RE = /(^|[^A-Za-z0-9_])(Bearer|Basic)[ \t]+(?!\[Filtered\])[^\s'",;}\])>&#]+/gi;

function normalizeName(name) {
    const text = String(name);
    return (text.length <= MAX_NAME_LENGTH ? text : text.slice(text.length - MAX_NAME_LENGTH))
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

// True for the name of a field that holds a credential: password, api_key, accessToken, x-auth, pin.
function isSensitiveName(name) {
    if (typeof name !== 'string' || !name) {
        return false;
    }
    const normalized = normalizeName(name);
    if (!normalized) {
        return false;
    }
    return SENSITIVE_NAME_SUBSTRING_RE.test(normalized)
        || SENSITIVE_NAME_TOKEN_RE.test(normalized)
        || normalized.replace(/author(?!iz)/g, '').includes('auth');
}

function isSensitiveQueryName(name) {
    if (typeof name !== 'string' || !name) {
        return false;
    }
    const normalized = normalizeName(name);
    if (!normalized) {
        return false;
    }
    return QUERY_NAME_SUBSTRING_RE.test(normalized)
        || QUERY_NAME_TOKEN_RE.test(normalized)
        || normalized.replace(/author(?!iz)/g, '').includes('auth');
}

function _decodeQueryName(raw) {
    try {
        return decodeURIComponent(raw.replace(/\+/g, ' '));
    } catch (_) {
        return raw;
    }
}

// A query string without its "?": the value of a parameter with a sensitive name becomes
// [Filtered]. The names and the other values stay as they were written.
function filterQueryString(query) {
    if (typeof query !== 'string' || !query) {
        return '';
    }
    const pairs = query.split('&');
    for (let i = 0; i < pairs.length; i += 1) {
        const pair = pairs[i];
        const equals = pair.indexOf('=');
        if (equals > 0) {
            const rawName = pair.slice(0, equals);
            const tail = rawName.length <= MAX_NAME_LENGTH * 3 ? rawName : rawName.slice(rawName.length - MAX_NAME_LENGTH * 3);
            if (isSensitiveQueryName(_decodeQueryName(tail))) {
                pairs[i] = `${rawName}=${FILTERED}`;
            }
        }
    }
    return pairs.join('&');
}

// A query string without its "?": every value becomes [Filtered]. The names stay, and so does a
// parameter that has no value.
function filterAllQueryValues(query) {
    if (typeof query !== 'string' || !query) {
        return '';
    }
    const pairs = query.split('&');
    for (let i = 0; i < pairs.length; i += 1) {
        const equals = pairs[i].indexOf('=');
        if (equals !== -1 && equals < pairs[i].length - 1) {
            pairs[i] = `${pairs[i].slice(0, equals)}=${FILTERED}`;
        }
    }
    return pairs.join('&');
}

// scheme://user:password@host becomes scheme://[Filtered]@host.
function _scrubUrlUserinfo(text) {
    let idx = text.indexOf('://');
    if (idx === -1) {
        return text;
    }
    const length = text.length;
    let out = '';
    let last = 0;
    while (idx !== -1) {
        const start = idx + 3;
        let pos = start;
        let at = -1;
        while (pos < length && !AUTHORITY_END.includes(text[pos])) {
            if (text[pos] === '@') {
                at = pos;
            }
            pos += 1;
        }
        if (at > start) {
            out += text.slice(last, start) + FILTERED;
            last = at;
        }
        idx = text.indexOf('://', pos);
    }
    return last === 0 ? text : out + text.slice(last);
}

// The sensitive name that ends just left of the separator at text[separator], or ''. Between the
// name and the separator there can be blanks and a closing quote. Nothing left of floor is read.
function _sensitiveNameBefore(text, separator, floor) {
    let nameEnd = separator;
    while (nameEnd > floor && (text[nameEnd - 1] === ' ' || text[nameEnd - 1] === '\t')) {
        nameEnd -= 1;
    }
    if (nameEnd > floor && (text[nameEnd - 1] === '"' || text[nameEnd - 1] === '\'')) {
        nameEnd -= 1;
    }
    let nameStart = nameEnd;
    const nameFloor = Math.max(floor, nameEnd - MAX_NAME_LENGTH);
    while (nameStart > nameFloor && NAME_CHARS.includes(text[nameStart - 1])) {
        nameStart -= 1;
    }
    if (nameStart === nameEnd) {
        return '';
    }
    const name = text.slice(nameStart, nameEnd);
    return isSensitiveName(name) && !NOT_A_FIELD_RE.test(name.toLowerCase()) ? name : '';
}

// True for text that ends in a sensitive name and "=" or ":", as the first argument of
// console.log('token:', token) does: the value is then in the next argument.
function endsWithSensitiveName(text) {
    if (typeof text !== 'string') {
        return false;
    }
    let end = text.length;
    while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t')) {
        end -= 1;
    }
    if (end === 0 || (text[end - 1] !== '=' && text[end - 1] !== ':')) {
        return false;
    }
    return _sensitiveNameBefore(text, end - 1, 0) !== '';
}

// name=value, name: value, "name": "value". The value of a sensitive name becomes [Filtered]; quotes
// around it stay. A value without quotes ends at white space or at one of & ' " > # , }
function _scrubPairs(text) {
    const length = text.length;
    let out = '';
    let last = 0;
    let pos = 0;
    while (pos < length) {
        const char = text[pos];
        if (char !== '=' && char !== ':') {
            pos += 1;
            continue;
        }
        const separator = pos;
        pos += 1;

        const name = _sensitiveNameBefore(text, separator, last);
        if (!name) {
            continue;
        }

        // Right of the separator: blanks, then the value.
        let valueStart = pos;
        while (valueStart < length && (text[valueStart] === ' ' || text[valueStart] === '\t')) {
            valueStart += 1;
        }
        let valueEnd = valueStart;
        const quote = text[valueStart];
        if (quote === '"' || quote === '\'') {
            const closing = text.indexOf(quote, valueStart + 1);
            if (closing === -1) {
                // No closing quote: all that follows could be the value.
                valueStart += 1;
                valueEnd = length;
            } else {
                valueStart += 1;
                valueEnd = closing;
            }
        } else {
            while (valueEnd < length && !BARE_VALUE_END.includes(text[valueEnd])) {
                valueEnd += 1;
            }
        }
        if (valueEnd === valueStart) {
            continue;
        }
        // "Authorization: <scheme> <credentials>": the scheme stays, and the rest of the line goes.
        if (char === ':' && quote !== '"' && quote !== '\'' && name.toLowerCase().endsWith('authorization')) {
            let next = valueEnd;
            while (next < length && (text[next] === ' ' || text[next] === '\t')) {
                next += 1;
            }
            let lineEnd = text.indexOf('\n', next);
            if (lineEnd === -1) {
                lineEnd = length;
            }
            if (next > valueEnd && lineEnd > next && !text.startsWith(FILTERED, next)) {
                valueStart = next;
                valueEnd = lineEnd;
            }
        }
        const value = text.slice(valueStart, valueEnd);
        const lower = value.toLowerCase();
        // "Authorization: Bearer [Filtered]" was handled as a whole already.
        if (!value.startsWith(FILTERED) && lower !== 'bearer' && lower !== 'basic') {
            out += text.slice(last, valueStart) + FILTERED;
            last = valueEnd;
        }
        pos = valueEnd;
    }
    return last === 0 ? text : out + text.slice(last);
}

// Removes three shapes of credential from free text: "Bearer <token>" and "Basic <token>", the
// userinfo of a URL, and the value after a sensitive name. E-mail and IP addresses are not touched.
function scrubText(text) {
    if (typeof text !== 'string' || text.length < 3) {
        return text;
    }
    let out = text;
    if (/bearer|basic/i.test(out)) {
        out = out.replace(AUTH_SCHEME_RE, (_match, before, scheme) => `${before}${scheme} ${FILTERED}`);
    }
    out = _scrubUrlUserinfo(out);
    if (out.includes('=') || out.includes(':')) {
        out = _scrubPairs(out);
    }
    return out;
}

module.exports = {
    FILTERED,
    isSensitiveName,
    isSensitiveQueryName,
    endsWithSensitiveName,
    filterQueryString,
    filterAllQueryValues,
    scrubText,
};
