import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getSlidesClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'formatSlidesParagraph',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: 'Set alignment, line spacing or bullets on a Slides text element. Use formatSlidesText for character styling.',
        parameters: z.object({
            presentationId: z.string(),
            objectId: z.string(),
            alignment: z.enum(['START', 'CENTER', 'END', 'JUSTIFIED']).optional(),
            lineSpacing: z.number().optional().describe('Percent of normal (100 = single, 150 = 1.5 lines).'),
            bulletStyle: z
                .enum(['NONE', 'DISC', 'ARROW', 'SQUARE', 'DIAMOND', 'STAR', 'NUMBERED'])
                .optional(),
        }),
        execute: async (args, { log }) => {
            const slidesApi = await getSlidesClient();
            const requests = [];

            if (args.alignment) {
                requests.push({
                    updateParagraphStyle: {
                        objectId: args.objectId,
                        style: { alignment: args.alignment },
                        fields: 'alignment',
                    },
                });
            }

            if (args.lineSpacing !== undefined) {
                requests.push({
                    updateParagraphStyle: {
                        objectId: args.objectId,
                        style: { lineSpacing: args.lineSpacing },
                        fields: 'lineSpacing',
                    },
                });
            }

            if (args.bulletStyle) {
                if (args.bulletStyle === 'NONE') {
                    requests.push({ deleteParagraphBullets: { objectId: args.objectId } });
                } else if (args.bulletStyle === 'NUMBERED') {
                    requests.push({
                        createParagraphBullets: { objectId: args.objectId, bulletPreset: 'NUMBERED_DIGIT_ALPHA_ROMAN' },
                    });
                } else {
                    requests.push({
                        createParagraphBullets: { objectId: args.objectId, bulletPreset: `BULLET_${args.bulletStyle}_CIRCLE_SQUARE` },
                    });
                }
            }

            if (requests.length === 0) throw new UserError('No formatting options specified');

            try {
                await slidesApi.presentations.batchUpdate({
                    presentationId: args.presentationId,
                    requestBody: { requests },
                });
                return JSON.stringify({ success: true, message: `Applied paragraph formatting to ${args.objectId}` });
            } catch (error) {
                log.error("Error formatting paragraph:", error.message || error);
                throw wrapOperationError('format paragraph', error, { status: error?.code });
            }
        },
    });
}
