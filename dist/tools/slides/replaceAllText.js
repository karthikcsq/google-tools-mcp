import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getSlidesClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'replaceAllTextInSlides',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Replace all matching text across a presentation.',
        parameters: z.object({
            presentationId: z.string(),
            containsText: z.string(),
            replaceText: z.string(),
            matchCase: z.boolean().optional().default(false),
        }),
        execute: async (args, { log }) => {
            const slidesApi = await getSlidesClient();

            try {
                const response = await slidesApi.presentations.batchUpdate({
                    presentationId: args.presentationId,
                    requestBody: {
                        requests: [
                            {
                                replaceAllText: {
                                    containsText: { text: args.containsText, matchCase: args.matchCase },
                                    replaceText: args.replaceText,
                                },
                            },
                        ],
                    },
                });

                const count = response.data.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0;
                return JSON.stringify({
                    success: true,
                    occurrencesChanged: count,
                    message: `Replaced ${count} occurrence(s) of "${args.containsText}"`,
                });
            } catch (error) {
                log.error("Error replacing text:", error.message || error);
                throw wrapOperationError('replace text', error, { status: error?.code });
            }
        },
    });
}
