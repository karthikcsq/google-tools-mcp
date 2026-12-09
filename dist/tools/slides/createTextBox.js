import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getSlidesClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'createSlidesTextBox',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Add a text box to a slide. Position and size in EMU (914400 = 1 inch).',
        parameters: z.object({
            presentationId: z.string(),
            pageObjectId: z.string(),
            text: z.string(),
            x: z.number(),
            y: z.number(),
            width: z.number(),
            height: z.number(),
            fontSize: z.number().optional().describe('Points.'),
            bold: z.boolean().optional(),
            italic: z.boolean().optional(),
        }),
        execute: async (args, { log }) => {
            const slidesApi = await getSlidesClient();
            const elementId = `textBox_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

            const requests = [
                {
                    createShape: {
                        objectId: elementId,
                        shapeType: 'TEXT_BOX',
                        elementProperties: {
                            pageObjectId: args.pageObjectId,
                            size: {
                                width: { magnitude: args.width, unit: 'EMU' },
                                height: { magnitude: args.height, unit: 'EMU' },
                            },
                            transform: {
                                scaleX: 1,
                                scaleY: 1,
                                translateX: args.x,
                                translateY: args.y,
                                unit: 'EMU',
                            },
                        },
                    },
                },
                {
                    insertText: { objectId: elementId, text: args.text, insertionIndex: 0 },
                },
            ];

            // Optional formatting
            const textStyle = {};
            const fields = [];
            if (args.fontSize) { textStyle.fontSize = { magnitude: args.fontSize, unit: 'PT' }; fields.push('fontSize'); }
            if (args.bold !== undefined) { textStyle.bold = args.bold; fields.push('bold'); }
            if (args.italic !== undefined) { textStyle.italic = args.italic; fields.push('italic'); }

            if (fields.length > 0) {
                requests.push({
                    updateTextStyle: {
                        objectId: elementId,
                        style: textStyle,
                        fields: fields.join(','),
                        textRange: { type: 'ALL' },
                    },
                });
            }

            try {
                await slidesApi.presentations.batchUpdate({
                    presentationId: args.presentationId,
                    requestBody: { requests },
                });
                return JSON.stringify({ success: true, objectId: elementId, message: `Created text box: ${elementId}` });
            } catch (error) {
                log.error("Error creating text box:", error.message || error);
                throw wrapOperationError('create text box', error, { status: error?.code });
            }
        },
    });
}
