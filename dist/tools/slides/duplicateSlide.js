import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getSlidesClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'duplicateSlide',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Duplicate a slide.',
        parameters: z.object({
            presentationId: z.string(),
            slideObjectId: z.string(),
        }),
        execute: async (args, { log }) => {
            const slidesApi = await getSlidesClient();

            try {
                const response = await slidesApi.presentations.batchUpdate({
                    presentationId: args.presentationId,
                    requestBody: {
                        requests: [{ duplicateObject: { objectId: args.slideObjectId } }],
                    },
                });

                const newId = response.data.replies?.[0]?.duplicateObject?.objectId;
                return JSON.stringify({
                    success: true,
                    originalId: args.slideObjectId,
                    duplicateId: newId || null,
                    message: `Duplicated slide ${args.slideObjectId}${newId ? ` -> ${newId}` : ''}`,
                });
            } catch (error) {
                log.error("Error duplicating slide:", error.message || error);
                throw wrapOperationError('duplicate slide', error, { status: error?.code });
            }
        },
    });
}
