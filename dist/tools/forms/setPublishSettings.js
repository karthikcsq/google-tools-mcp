import { publicError, isPublicError } from '../../errors.js';
import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { getFormsClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'set_publish_settings',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: 'Set whether a form is published as a template and whether respondents must sign in.',
        parameters: z.object({
            formId: z.string(),
            publishAsTemplate: z
                .boolean()
                .optional(),
            requireAuthentication: z
                .boolean()
                .optional(),
        }),
        execute: async (args, { log }) => {
            const forms = await getFormsClient();
            log.info("Setting publish settings for form:", args.formId);

            const body = {};
            if (args.publishAsTemplate !== undefined) {
                body.publishAsTemplate = args.publishAsTemplate;
            }
            if (args.requireAuthentication !== undefined) {
                body.requireAuthentication = args.requireAuthentication;
            }

            if (Object.keys(body).length === 0) {
                throw publicError('At least one setting (publishAsTemplate or requireAuthentication) must be provided.');
            }

            try {
                await forms.forms.setPublishSettings({
                    formId: args.formId,
                    requestBody: body,
                });

                return JSON.stringify({
                    url: `https://docs.google.com/forms/d/${args.formId}/edit`,
                    success: true,
                    formId: args.formId,
                    message: 'Publish settings updated successfully.',
                    appliedSettings: body,
                });
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error setting publish settings:", error.message || error);
                throw toolError(error, 'set form publish settings', {
                    401: 'Authentication failed. Try logging out and re-authenticating.',
                    404: `Form not found: ${args.formId}`,
                });
            }
        },
    });
}
