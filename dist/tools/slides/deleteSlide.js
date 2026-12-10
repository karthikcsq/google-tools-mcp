import { z } from 'zod';
import { getSlidesClient } from '../../clients.js';
import { slidesFailure } from './builders.js';

export function register(server) {
    server.addTool({
        name: 'deleteSlide',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Delete a slide.',
        parameters: z.object({
            presentationId: z.string(),
            slideObjectId: z.string(),
        }),
        execute: async (args, { log }) => {
            const slidesApi = await getSlidesClient();

            try {
                await slidesApi.presentations.batchUpdate({
                    presentationId: args.presentationId,
                    requestBody: {
                        requests: [{ deleteObject: { objectId: args.slideObjectId } }],
                    },
                });
                return JSON.stringify({ success: true, message: `Deleted slide ${args.slideObjectId}` });
            } catch (error) {
                throw slidesFailure(error, log, "Error deleting slide:", 'delete slide');
            }
        },
    });
}
