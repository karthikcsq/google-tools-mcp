// Parameters and per-id batching shared by the Gmail message and thread tools.
import { z } from 'zod';
import { getMissingScope } from '../../authScopes.js';
import { describeGoogleFailure } from '../../errors.js';

export const TrashParameters = z.object({
    ids: z.union([z.string(), z.array(z.string())]),
    action: z.enum(['trash', 'untrash']),
});

/** Runs `call` for each id on its own; a failed id reports its error instead of failing the batch. */
export function perId(ids, call, failure) {
    return Promise.all(ids.map(async (id) => {
        try {
            return await call(id);
        } catch (e) {
            return { id, error: getMissingScope(e) || describeGoogleFailure(e, failure) };
        }
    }));
}

/** Trash or untrash each id on its own. */
export async function trashEach(gmail, resource, noun, params) {
    const ids = Array.isArray(params.ids) ? params.ids : [params.ids];
    const fn = params.action === 'untrash' ? 'untrash' : 'trash';
    const results = await perId(ids, async (id) => (await gmail.users[resource][fn]({ userId: 'me', id })).data, `Failed to ${fn} ${noun}`);
    return JSON.stringify(ids.length === 1 ? results[0] : results);
}

/** Output-shape parameters shared by the message and thread read tools. */
export const FormatParameter = z.enum(['full', 'clean', 'metadata']).optional();
export const CleanFormatParameter = FormatParameter.default('clean').describe('clean strips quoted history; metadata is headers only; full is the MIME tree.');
export const bodyParameters = {
    maxBodyChars: z.number().optional().default(3000).describe('Per text body, not per response; 0 = unlimited.'),
    includeQuoted: z.boolean().optional().default(false),
    includeBodyHtml: z.boolean().optional().describe('full format only.'),
};
