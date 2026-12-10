import { UserError } from '../../errors.js';
import { z } from 'zod';
import { getSlidesClient } from '../../clients.js';
import { rgbColor, solidFill, slidesFailure, RgbParameter, RgbaParameter } from './builders.js';

export function register(server) {
    server.addTool({
        name: 'styleSlidesShape',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: "Set a Slides shape's fill and outline.",
        parameters: z.object({
            presentationId: z.string(),
            objectId: z.string(),
            backgroundColor: RgbaParameter
                .optional()
                .describe('RGBA 0-1.'),
            outlineColor: RgbParameter
                .optional()
                .describe('RGB 0-1.'),
            outlineWeight: z.number().optional().describe('Points.'),
            outlineDashStyle: z
                .enum(['SOLID', 'DOT', 'DASH', 'DASH_DOT', 'LONG_DASH', 'LONG_DASH_DOT'])
                .optional(),
        }),
        execute: async (args, { log }) => {
            const slidesApi = await getSlidesClient();
            const shapeProperties = {};
            const fields = [];

            if (args.backgroundColor) {
                shapeProperties.shapeBackgroundFill = {
                    solidFill: solidFill(args.backgroundColor),
                };
                fields.push('shapeBackgroundFill');
            }

            const outline = {};
            let hasOutline = false;

            if (args.outlineColor) {
                outline.outlineFill = {
                    solidFill: {
                        color: rgbColor(args.outlineColor),
                    },
                };
                hasOutline = true;
            }
            if (args.outlineWeight !== undefined) {
                outline.weight = { magnitude: args.outlineWeight, unit: 'PT' };
                hasOutline = true;
            }
            if (args.outlineDashStyle) {
                outline.dashStyle = args.outlineDashStyle;
                hasOutline = true;
            }
            if (hasOutline) {
                shapeProperties.outline = outline;
                fields.push('outline');
            }

            if (fields.length === 0) throw new UserError('No styling options specified');

            try {
                await slidesApi.presentations.batchUpdate({
                    presentationId: args.presentationId,
                    requestBody: {
                        requests: [
                            {
                                updateShapeProperties: {
                                    objectId: args.objectId,
                                    shapeProperties,
                                    fields: fields.join(','),
                                },
                            },
                        ],
                    },
                });
                return JSON.stringify({ success: true, message: `Applied styling to shape ${args.objectId}` });
            } catch (error) {
                throw slidesFailure(error, log, "Error styling shape:", 'style shape');
            }
        },
    });
}
