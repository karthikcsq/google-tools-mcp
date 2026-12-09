import { z } from 'zod';
import { getMissingScope } from '../../authScopes.js';
import { describeGoogleFailure } from '../../errors.js';

export const TrashParameters = z.object({
    ids: z.union([z.string(), z.array(z.string())]),
    action: z.enum(['trash', 'untrash']),
});

/** Trash or untrash each id on its own; a failed id reports its error instead of failing the batch. */
export async function trashEach(gmail, resource, noun, params) {
    const ids = Array.isArray(params.ids) ? params.ids : [params.ids];
    const fn = params.action === 'untrash' ? 'untrash' : 'trash';
    const results = await Promise.all(
        ids.map(async (id) => {
            try {
                const { data } = await gmail.users[resource][fn]({ userId: 'me', id });
                return data;
            } catch (e) {
                return { id, error: getMissingScope(e) || describeGoogleFailure(e, `Failed to ${fn} ${noun}`) };
            }
        })
    );
    return JSON.stringify(ids.length === 1 ? results[0] : results);
}
