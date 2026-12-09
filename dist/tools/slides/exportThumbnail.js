import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getSlidesClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'exportSlideThumbnail',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'Get a PNG or JPEG thumbnail URL for a slide.',
        parameters: z.object({
            presentationId: z.string(),
            slideObjectId: z.string(),
            mimeType: z.enum(['PNG', 'JPEG']).optional().default('PNG'),
            size: z.enum(['SMALL', 'MEDIUM', 'LARGE']).optional().default('LARGE'),
        }),
        execute: async (args, { log }) => {
            const slidesApi = await getSlidesClient();

            try {
                const response = await slidesApi.presentations.pages.getThumbnail({
                    presentationId: args.presentationId,
                    pageObjectId: args.slideObjectId,
                    'thumbnailProperties.mimeType': args.mimeType,
                    'thumbnailProperties.thumbnailSize': args.size,
                });

                const url = response.data?.contentUrl;
                if (!url) throw new UserError('No thumbnail URL returned by Google Slides API.');

                return JSON.stringify({
                    slideObjectId: args.slideObjectId,
                    mimeType: args.mimeType,
                    size: args.size,
                    thumbnailUrl: url,
                });
            } catch (error) {
                if (error instanceof UserError) throw error;
                log.error("Error exporting thumbnail:", error.message || error);
                throw wrapOperationError('export thumbnail', error, { status: error?.code });
            }
        },
    });
}
