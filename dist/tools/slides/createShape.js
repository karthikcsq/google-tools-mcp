import { z } from 'zod';
import { getSlidesClient } from '../../clients.js';
import { solidFill, slidesFailure, RgbaParameter, createShapeRequest } from './builders.js';

export function register(server) {
    server.addTool({
        name: 'createSlidesShape',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Add a shape to a slide. Position and size in EMU (914400 = 1 inch).',
        parameters: z.object({
            presentationId: z.string(),
            pageObjectId: z.string(),
            shapeType: z
                .enum(['RECTANGLE', 'ELLIPSE', 'DIAMOND', 'TRIANGLE', 'STAR', 'ROUND_RECTANGLE', 'ARROW']),
            x: z.number(),
            y: z.number(),
            width: z.number(),
            height: z.number(),
            backgroundColor: RgbaParameter
                .optional()
                .describe('RGBA 0-1.'),
        }),
        execute: async (args, { log }) => {
            const slidesApi = await getSlidesClient();
            const elementId = `shape_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

            const requests = [
                createShapeRequest(elementId, args.shapeType, args),
            ];

            if (args.backgroundColor) {
                requests.push({
                    updateShapeProperties: {
                        objectId: elementId,
                        shapeProperties: {
                            shapeBackgroundFill: {
                                solidFill: solidFill(args.backgroundColor),
                            },
                        },
                        fields: 'shapeBackgroundFill',
                    },
                });
            }

            try {
                await slidesApi.presentations.batchUpdate({
                    presentationId: args.presentationId,
                    requestBody: { requests },
                });
                return JSON.stringify({ success: true, objectId: elementId, message: `Created ${args.shapeType} shape: ${elementId}` });
            } catch (error) {
                throw slidesFailure(error, log, "Error creating shape:", 'create shape');
            }
        },
    });
}
