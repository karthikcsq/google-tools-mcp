import { UserError } from '../../errors.js';
import { z } from 'zod';
import { getSlidesClient } from '../../clients.js';
import { rgbColor, slidesFailure, RgbParameter } from './builders.js';

export function register(server) {
    server.addTool({
        name: 'formatSlidesText',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: 'Style characters in a Slides text element (find objectId with getPresentation). Use formatSlidesParagraph for alignment and spacing.',
        parameters: z.object({
            presentationId: z.string(),
            objectId: z.string(),
            startIndex: z.number().min(0).optional().describe('0-based; omit both indices for all text.'),
            endIndex: z.number().min(0).optional(),
            bold: z.boolean().optional(),
            italic: z.boolean().optional(),
            underline: z.boolean().optional(),
            strikethrough: z.boolean().optional(),
            fontSize: z.number().optional().describe('Points.'),
            fontFamily: z.string().optional(),
            foregroundColor: RgbParameter
                .optional()
                .describe('RGB 0-1.'),
        }),
        execute: async (args, { log }) => {
            const slidesApi = await getSlidesClient();

            const textStyle = {};
            const fields = [];

            if (args.bold !== undefined) { textStyle.bold = args.bold; fields.push('bold'); }
            if (args.italic !== undefined) { textStyle.italic = args.italic; fields.push('italic'); }
            if (args.underline !== undefined) { textStyle.underline = args.underline; fields.push('underline'); }
            if (args.strikethrough !== undefined) { textStyle.strikethrough = args.strikethrough; fields.push('strikethrough'); }
            if (args.fontSize !== undefined) {
                textStyle.fontSize = { magnitude: args.fontSize, unit: 'PT' };
                fields.push('fontSize');
            }
            if (args.fontFamily !== undefined) { textStyle.fontFamily = args.fontFamily; fields.push('fontFamily'); }
            if (args.foregroundColor) {
                textStyle.foregroundColor = {
                    opaqueColor: rgbColor(args.foregroundColor),
                };
                fields.push('foregroundColor');
            }

            if (fields.length === 0) throw new UserError('No formatting options specified');

            const request = {
                updateTextStyle: {
                    objectId: args.objectId,
                    style: textStyle,
                    fields: fields.join(','),
                    textRange:
                        args.startIndex !== undefined && args.endIndex !== undefined
                            ? { type: 'FIXED_RANGE', startIndex: args.startIndex, endIndex: args.endIndex }
                            : { type: 'ALL' },
                },
            };

            try {
                await slidesApi.presentations.batchUpdate({
                    presentationId: args.presentationId,
                    requestBody: { requests: [request] },
                });
                return JSON.stringify({ success: true, message: `Applied text formatting to ${args.objectId}` });
            } catch (error) {
                throw slidesFailure(error, log, "Error formatting text:", 'format text');
            }
        },
    });
}
