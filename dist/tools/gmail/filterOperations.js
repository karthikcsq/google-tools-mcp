import { UserError } from '../../errors.js';
import { isDeepStrictEqual } from 'node:util';

export function compileCriteria(criteria = {}) {
    const terms = [];
    for (const [key, value] of Object.entries(criteria)) {
        switch (key) {
            case 'from':
            case 'to':
            case 'subject':
                if (!value.trim() || /[(){}":]/.test(value)) throw new UserError('Cannot faithfully translate ' + key + ' to Gmail search.');
                terms.push(key + ':(' + value + ')');
                break;
            case 'query':
            case 'negatedQuery':
                if (value.trim()) terms.push((key === 'query' ? '(' : '-(') + value + ')');
                break;
            case 'hasAttachment':
                if (value) terms.push('has:attachment');
                break;
            case 'size':
            case 'sizeComparison':
                break;
            case 'excludeChats':
                if (!value) break;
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
    return terms.join(' ');
}

async function collect(messages, q, ids, preview) {
    let pageToken;
    const seen = new Set();
    do {
        if (seen.has(pageToken)) throw new UserError('Gmail repeated a search page token.');
        if (preview && seen.size === 20) throw new UserError('Preview exceeds 20 pages. Narrow the criteria for an exact count.');
        seen.add(pageToken);
        const { data } = await messages.list({ userId: 'me', q, pageToken, maxResults: 500, includeSpamTrash: false, fields: 'nextPageToken,messages/id' });
        for (const message of data.messages || []) ids.add(message.id);
        pageToken = data.nextPageToken;
    } while (pageToken);
}

export async function previewFilter(messages, criteria) {
    const ids = new Set();
    await collect(messages, compileCriteria(criteria), ids, true);
    const sample = await Promise.all([...ids].slice(0, 5).map(async id => {
        const headers = ['From', 'Subject', 'Date'];
        const { data } = await messages.get({ userId: 'me', id, format: 'metadata', metadataHeaders: headers });
        const result = { id };
        for (const name of headers) result[name.toLowerCase()] = data.payload?.headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? null;
        return result;
    }));
    return { matched: ids.size, sample };
}

export async function writeFilter(gmail, params) {
    const filters = gmail.users.settings.filters;
    const updating = params.action === 'update';
    if (updating && !params.criteria && !params.filterAction) throw new UserError('update requires criteria or filterAction.');
    const old = updating ? (await filters.get({ userId: 'me', id: params.id })).data : {};
    const criteria = { ...old.criteria, ...params.criteria };
    const action = { ...old.action, ...params.filterAction };
    const q = params.applyToExisting && compileCriteria(criteria);
    const diff = {};
    for (const [group, fields] of Object.entries({ criteria, action })) {
        for (const [key, after] of Object.entries(fields)) {
            const before = old[group]?.[key];
            if (!isDeepStrictEqual(before, after)) diff[group + '.' + key] = { before: before ?? null, after };
        }
    }
    const unchanged = updating && !Object.keys(diff).length;
    const filter = unchanged ? old : (await filters.create({ userId: 'me', requestBody: { criteria, action } })).data;
    if (updating && !unchanged && filter.id !== params.id) {
        if (!filter.id) throw new UserError('Replacement ID missing. Original filter retained.');
        try {
            await filters.delete({ userId: 'me', id: params.id });
        } catch {
            throw new UserError('Created replacement ' + filter.id + '. Could not confirm deletion of original ' + params.id + '. Inspect both IDs before retrying.');
        }
    }
    if (!updating && !q) return filter;
    const result = updating ? { filter, diff } : { filter };
    if (!q) return result;
    const ids = new Set();
    const progress = { matched: 0, modified: 0, complete: false };
    result.appliedToExisting = progress;
    if (action.forward) progress.skipped = ['forward'];
    try {
        // Finish listing before modifying labels that could change the search results.
        await collect(gmail.users.messages, q, ids, false);
        const list = [...ids];
        if (action.addLabelIds?.length || action.removeLabelIds?.length) {
            for (let start = 0; start < list.length; start += 1000) {
                const batch = list.slice(start, start + 1000);
                await gmail.users.messages.batchModify({ userId: 'me', requestBody: { ids: batch, addLabelIds: action.addLabelIds, removeLabelIds: action.removeLabelIds } });
                progress.modified += batch.length;
            }
        }
        progress.complete = true;
    } catch {
        progress.warning = 'Filter saved. Existing-mail processing stopped. Counts reflect confirmed progress.';
    }
    progress.matched = ids.size;
    return result;
}
