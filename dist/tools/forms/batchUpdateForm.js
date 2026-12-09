import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getFormsClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'batch_update_form',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Apply Google Forms API batchUpdate requests: each object has exactly one of createItem, updateItem, deleteItem, moveItem, updateFormInfo, updateSettings.',
        parameters: z.object({
            formId: z.string(),
            requests: z
                .array(z.record(z.any()))
                .min(1),
        }),
        execute: async (args, { log }) => {
            const forms = await getFormsClient();
            log.info("Batch updating form", `${args.formId} with ${args.requests.length} request(s)`);

            const validKeys = new Set([
                'createItem',
                'updateItem',
                'deleteItem',
                'moveItem',
                'updateFormInfo',
                'updateSettings',
            ]);

            for (const req of args.requests) {
                const keys = Object.keys(req);
                if (keys.length !== 1 || !validKeys.has(keys[0])) {
                    throw publicError(
                        `Invalid request object. Each request must have exactly one key from: ${[...validKeys].join(', ')}. Got: ${keys.join(', ')}`,
                    );
                }
            }

            try {
                const response = await forms.forms.batchUpdate({
                    formId: args.formId,
                    requestBody: { requests: args.requests },
                });
                const data = response.data;
                const replies = data.replies || [];

                const result = {
                    url: `https://docs.google.com/forms/d/${args.formId}/edit`,
                    requestsApplied: args.requests.length,
                    repliesReceived: replies.length,
                };

                const createdItems = [];
                for (const reply of replies) {
                    if (reply.createItem) {
                        const ci = reply.createItem;
                        createdItems.push({
                            itemId: ci.itemId,
                            questionId: ci.questionId?.[0] || null,
                        });
                    }
                }
                if (createdItems.length > 0) {
                    result.createdItems = createdItems;
                }

                return JSON.stringify(result, null, 2);
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error batch updating form:", error.message || error);
                if (error.code === 401)
                    throw publicError('Authentication failed. Try logging out and re-authenticating.', error);
                if (error.code === 404) throw publicError(`Form not found: ${args.formId}`, error);
throw wrapOperationError('batch update form', error, { status: error?.code });
            }
        },
    });
}
