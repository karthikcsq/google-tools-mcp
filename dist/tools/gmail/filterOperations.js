import { UserError, recoveryError, getPublicErrorMessage, redactDiagnostic } from '../../errors.js';
import { isDeepStrictEqual } from 'node:util';

const searchKeyword = /^(?:OR|AND|AROUND)$/i;

export function compileCriteria(criteria = {}) {
    const terms = [];
    for (const [key, value] of Object.entries(criteria)) {
        switch (key) {
            case 'from':
            case 'to': {
                if (!/^[\p{L}\p{N}][\p{L}\p{N}._+@-]*$/u.test(value) || searchKeyword.test(value) || /^me$/i.test(value) || value.endsWith('@'))
                    throw new UserError('Use a single plain sender or recipient in ' + key + ' for mailbox searches.');
                terms.push(key === 'to' ? '{to:' + value + ' cc:' + value + ' bcc:' + value + '}' : 'from:' + value);
                break;
            }
            case 'subject': {
                const phrase = value.trim().replace(/\s+/g, ' ');
                if (!phrase || /[()"\\]/.test(phrase)) throw new UserError('Cannot quote this subject faithfully for mailbox search.');
                terms.push('subject:"' + phrase + '"');
                break;
            }
            case 'query':
                if (/["(){}\\]/.test(value)) throw new UserError('Cannot safely group this query. Use simple search terms or operators.');
                if (value.trim()) terms.push('(' + value + ')');
                break;
            case 'negatedQuery':
                if (!/^[\p{L}\p{N}]+$/u.test(value) || searchKeyword.test(value)) throw new UserError('Mailbox search supports only a single plain negatedQuery term. Multi-term filter UI semantics are undocumented.');
                terms.push('-' + value);
                break;
            case 'hasAttachment':
                if (value) terms.push('has:attachment');
                break;
            case 'size':
            case 'sizeComparison':
                break;
            case 'excludeChats':
                if (value) throw new UserError('Cannot faithfully translate excludeChats: Gmail Help does not document an equivalent mail search operator.');
                break;
            default:
                throw new UserError('Cannot faithfully translate filter criterion: ' + key);
        }
    }
    if ('size' in criteria || 'sizeComparison' in criteria) {
        if (!Number.isSafeInteger(criteria.size) || criteria.size < 0 || !['larger', 'smaller'].includes(criteria.sizeComparison))
            throw new UserError('Search requires a nonnegative integer size and a larger or smaller sizeComparison.');
        terms.push(criteria.sizeComparison + ':' + criteria.size);
    }
    if (!terms.length) throw new UserError('Provide searchable filter criteria.');
    return terms.join(' ') + ' -in:sent -in:drafts -in:spam -in:trash';
}

async function collect(messages, q, ids) {
    let pageToken;
    const seen = new Set();
    do {
        if (seen.has(pageToken)) throw new UserError('Gmail repeated a search page token.');
        if (seen.size === 20) return false;
        seen.add(pageToken);
        const { data } = await messages.list({ userId: 'me', q, pageToken, maxResults: 500, includeSpamTrash: false, fields: 'nextPageToken,messages/id' });
        for (const message of data.messages || []) ids.add(message.id);
        pageToken = data.nextPageToken;
    } while (pageToken);
    return true;
}

export async function previewFilter(messages, criteria) {
    const ids = new Set();
    const complete = await collect(messages, compileCriteria(criteria), ids);
    const sample = await Promise.all([...ids].slice(0, 5).map(async id => {
        const headers = ['From', 'Subject', 'Date'];
        const { data } = await messages.get({ userId: 'me', id, format: 'metadata', metadataHeaders: headers });
        const result = { id };
        for (const name of headers) result[name.toLowerCase()] = data.payload?.headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? null;
        return result;
    }));
    return { matched: ids.size, complete, sample };
}

function failureReason(error, operation, log) {
    const status = error?.response?.status ?? error?.code;
    log.error("filterOperations diagnostic:", operation + ': ' + redactDiagnostic(error?.message ?? 'Unknown failure'));
    return getPublicErrorMessage(error) ?? ({
        400: 'Gmail rejected the request.',
        401: 'Gmail authentication is required.',
        403: 'Gmail denied permission.',
        404: 'The Gmail resource could not be found.',
        429: 'Gmail rate limit reached. Wait before retrying.',
    }[status] ?? 'Gmail did not confirm the operation.');
}

export async function writeFilter(gmail, params, log = console) {
    const filters = gmail.users.settings.filters;
    const updating = params.action === 'update';
    if (updating && !params.criteria && !params.filterAction && !params.applyToExisting) throw new UserError('update requires criteria or filterAction.');
    const old = updating ? (await filters.get({ userId: 'me', id: params.id })).data : {};
    const criteria = { ...old.criteria, ...params.criteria };
    const action = { ...old.action, ...params.filterAction };

    const diff = {};
    for (const [group, fields] of Object.entries({ criteria, action })) {
        for (const [key, after] of Object.entries(fields)) {
            const before = old[group]?.[key];
            if (after === null) {
                if (!updating) throw new UserError('Only update accepts null to clear a field.');
                delete fields[key];
                if (before === undefined) continue;
            }
            if (!isDeepStrictEqual(before, after)) diff[group + '.' + key] = { before: before ?? null, after };
        }
    }
    const hasLabels = Boolean(action.addLabelIds?.length || action.removeLabelIds?.length);
    const q = params.applyToExisting && hasLabels && compileCriteria(criteria);
    const unchanged = updating && !Object.keys(diff).length;
    const filter = unchanged ? old : (await filters.create({ userId: 'me', requestBody: { criteria, action } })).data;
    if (updating && !unchanged && filter.id !== params.id) {
        if (!filter.id) throw new UserError('Replacement ID missing. Original filter retained.');
        try {
            await filters.delete({ userId: 'me', id: params.id });
       } catch (error) {
            const reason = failureReason(error, 'delete original filter', log);
            throw recoveryError('Created replacement ' + filter.id + '. Could not confirm deletion of original ' + params.id + '. ' + reason + (params.applyToExisting ? ' Existing-mail processing was skipped.' : '') + ' Inspect both IDs before retrying.', error);
        }
    }
    if (!updating && !params.applyToExisting) return filter;
    const result = updating ? { filter, diff } : { filter };
    if (!params.applyToExisting) return result;
    const ids = new Set();
    const progress = { matched: 0, modified: 0, complete: false };
    result.appliedToExisting = progress;
    if (action.forward) progress.skipped = ['forward'];
    if (!hasLabels) {
        Object.assign(progress, { matched: null, complete: true, scanned: false });
        return result;
    }
    progress.matchCountExact = false;
    try {
        // Finish listing before modifying labels that could change the search results.
        progress.matchCountExact = await collect(gmail.users.messages, q, ids);
        if (!progress.matchCountExact) {
            progress.matched = ids.size;
            progress.warning = 'Search exceeded 20 pages. No labels applied. Narrow the criteria before retrying.';
            return result;
        }
        const list = [...ids];
        for (let start = 0; start < list.length; start += 1000) {
            const batch = list.slice(start, start + 1000);
            await gmail.users.messages.batchModify({ userId: 'me', requestBody: { ids: batch, addLabelIds: action.addLabelIds, removeLabelIds: action.removeLabelIds } });
            progress.modified += batch.length;
        }
        progress.complete = true;
    } catch (error) {
        progress.retry = { action: 'update', id: filter.id, applyToExisting: true };
        progress.reason = failureReason(error, 'apply filter to existing mail', log);
        progress.warning = 'Filter saved. Existing-mail processing stopped. Counts reflect confirmed progress. Retry with the supplied update parameters.';
    }
    progress.matched = ids.size;
    return result;
}
