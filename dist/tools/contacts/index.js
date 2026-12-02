import { createHash } from 'node:crypto';
import { z } from 'zod';
import { getContactsClient } from '../../clients.js';
import { publicError, isPublicError } from '../../errors.js';

import { isInvalidGrantError, missingScopeError } from '../../authScopes.js';

const warmups = new WeakMap();
const allowedFields = ['names', 'emailAddresses', 'phoneNumbers'];
const fields = z.array(z.enum(allowedFields)).min(1).optional()
    .describe('Contact fields to retrieve. Defaults to names, email addresses and phone numbers.');

function compact(person, selected) {
    const contact = { resourceName: person.resourceName };
    for (const field of selected) {
        contact[field] = (person[field] ?? []).map(entry =>
            field === 'names' ? entry.displayName : entry.value && { value: entry.value, type: entry.type ?? null, primary: entry.metadata?.primary === true }).filter(Boolean);
    }
    return contact;
}

export function register(server, clientForCall = getContactsClient) {
    function add(name, description, parameters, read) {
        server.addTool({
            name, description, annotations: { readOnlyHint: true, openWorldHint: true },
            parameters: z.object({ ...parameters, fields }),
            async execute(args) {
                const api = await clientForCall();
                const selected = args.fields ?? allowedFields;
                try {
                    return JSON.stringify(await read(api.people, args, selected, selected.join(',')));
                } catch (error) {
                    if (isInvalidGrantError(error)) throw error;
                    const details = error.response?.data?.error;
                    if (details?.details?.some(item => item.reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT')
                        || details?.errors?.some(item => item.reason === 'insufficientPermissions')) {
                        throw missingScopeError('contacts');
                    }
                    if (isPublicError(error)) throw error;
                    if (details?.details?.some(item => item.reason === 'SERVICE_DISABLED')) {
                        throw publicError('Enable the People API in your Google Cloud project and retry.');
                    }
                    // Google errors can carry the query, response and request URL.
                    throw publicError('Google Contacts request failed. Check the contact resource, page token and People API configuration.');
                }
            },
        });
    }

    add('listContacts', 'Browse saved contacts by page. Use searchContacts for a name, email or phone prefix. Pass nextPageToken as pageToken with the same options to continue.', {
        pageSize: z.number().int().min(1).max(1000).optional(),
        pageToken: z.string().min(1).optional(),
    }, async (people, { pageSize = 100, pageToken }, selected, mask) => {
        const { data } = await people.connections.list({ resourceName: 'people/me', personFields: mask, pageSize, pageToken, sources: ['READ_SOURCE_TYPE_CONTACT'] });
        return { contacts: (data.connections ?? []).map(p => compact(p, selected)), nextPageToken: data.nextPageToken ?? null };
    });

    add('searchContacts', 'Find saved contacts by name, email or phone prefix. Use getContact when you know the resource name. Returns up to 30 matches. Only the first search after warming the cache retries an empty result. The cache warms again after ten minutes or a credential change.', {
        query: z.string().trim().min(1),
        pageSize: z.number().int().min(1).max(30).optional(),
    }, async (people, { query, pageSize = 10 }, selected, readMask) => {
        // People API requires an empty warmup query before searching its cache.
        const credentials = people.context?._options.auth?.credentials;
        const token = credentials?.refresh_token ?? credentials?.access_token;
        const identity = token && createHash('sha256').update(token).digest('hex');
        let state = warmups.get(people);
        const cold = !state || state.identity !== identity || Date.now() - state.started >= 600_000;
        if (cold) {
            state = { identity, started: Date.now(), ready: people.searchContacts({ query: '', readMask, pageSize: 1 }) };
            warmups.set(people, state);
        }
        try {
            await state.ready;
        } catch (error) {
            if (warmups.get(people) === state) warmups.delete(people);
            throw error;
        }
        const search = () => people.searchContacts({ query, readMask, pageSize });
        let { data } = await search();
        if (cold && !data.results?.length) {
            await new Promise(resolve => setTimeout(resolve, 1500));
            ({ data } = await search());
        }
        return { contacts: (data.results ?? []).map(({ person }) => compact(person, selected)) };
    });

    add('getContact', 'Read one saved contact by its resource name. Use searchContacts to find that name.', {
        resourceName: z.string().regex(/^people\/[A-Za-z0-9_-]+$/),
    }, async (people, { resourceName }, selected, personFields) => {
        const { data } = await people.get({ resourceName, personFields, sources: ['READ_SOURCE_TYPE_CONTACT'] });
        return compact(data, selected);
    });
}
