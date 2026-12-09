import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getSlidesClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'reorderSlides',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Move slides to a new position.',
        parameters: z.object({
            presentationId: z.string(),
            slideObjectIds: z.array(z.string()).min(1),
            insertionIndex: z.number().int().min(0).describe('0-based.'),
        }),
        execute: async (args, { log }) => {
            const slidesApi = await getSlidesClient();

            try {
                await slidesApi.presentations.batchUpdate({
                    presentationId: args.presentationId,
                    requestBody: {
                        requests: [
                            {
                                updateSlidesPosition: {
                                    slideObjectIds: args.slideObjectIds,
                                    insertionIndex: args.insertionIndex,
                                },
                            },
                        ],
                    },
                });
                return JSON.stringify({
                    success: true,
                    message: `Reordered ${args.slideObjectIds.length} slide(s) to index ${args.insertionIndex}`,
                });
            } catch (error) {
                log.error("Error reordering slides:", error.message || error);
                throw wrapOperationError('reorder slides', error, { status: error?.code });
            }
        },
    });
}
