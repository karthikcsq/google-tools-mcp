import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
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
                }, null, 2);
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error setting publish settings:", error.message || error);
                if (error.code === 401)
                    throw publicError('Authentication failed. Try logging out and re-authenticating.', error);
                if (error.code === 404) throw publicError(`Form not found: ${args.formId}`, error);
throw wrapOperationError('set form publish settings', error, { status: error?.code });
            }
        },
    });
}
