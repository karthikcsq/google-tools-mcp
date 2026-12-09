import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getFormsClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'create_form',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Create a Google Form. Returns its ID, edit URL and responder URL.',
        parameters: z.object({
            title: z.string(),
            description: z.string().optional().describe('A description displayed at the top of the form'),
            documentTitle: z
                .string()
                .optional()
                .describe('Drive title; default the form title.'),
        }),
        execute: async (args, { log }) => {
            const forms = await getFormsClient();
            log.info("Creating form:", args.title);

            const body = {
                info: {
                    title: args.title,
                    documentTitle: args.documentTitle || args.title,
                },
            };
            if (args.description) {
                body.info.description = args.description;
            }

            try {
                const response = await forms.forms.create({ requestBody: body });
                const form = response.data;

                return JSON.stringify(
                    {
                        formId: form.formId,
                        title: form.info?.title,
                        editUrl: `https://docs.google.com/forms/d/${form.formId}/edit`,
                        responderUrl: form.responderUri || `https://docs.google.com/forms/d/${form.formId}/viewform`,
                    },
                    null,
                    2,
                );
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error creating form:", error.message || error);
                if (error.code === 401)
                    throw publicError('Authentication failed. Try logging out and re-authenticating.', error);
throw wrapOperationError('create form', error, { status: error?.code });
            }
        },
    });
}
