import { publicError, isPublicError } from '../../errors.js';
import { toolError } from '../toolErrors.js';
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

                return JSON.stringify(result);
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error batch updating form:", error.message || error);
                throw toolError(error, 'batch update form', {
                    401: 'Authentication failed. Try logging out and re-authenticating.',
                    404: `Form not found: ${args.formId}`,
                });
            }
        },
    });
}
