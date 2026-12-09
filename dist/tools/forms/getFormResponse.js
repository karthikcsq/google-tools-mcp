import { isPublicError } from '../../errors.js';
import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { getFormsClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'get_form_response',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: "Get one form response's answers keyed by question ID. Use list_form_responses to find IDs.",
        parameters: z.object({
            formId: z.string(),
            responseId: z.string(),
        }),
        execute: async (args, { log }) => {
            const forms = await getFormsClient();
            log.info("Getting response", `${args.responseId} for form: ${args.formId}`);

            try {
                const response = await forms.forms.responses.get({
                    formId: args.formId,
                    responseId: args.responseId,
                });
                const r = response.data;

                return JSON.stringify(
                    {
                        responseId: r.responseId,
                        createTime: r.createTime,
                        lastSubmittedTime: r.lastSubmittedTime,
                        answers: r.answers || {},
                    },
                    null,
                    2,
                );
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error getting form response:", error.message || error);
                throw toolError(error, 'get form response', {
                    401: 'Authentication failed. Try logging out and re-authenticating.',
                    404: `Form or response not found: ${args.formId} / ${args.responseId}`,
                });
            }
        },
    });
}
