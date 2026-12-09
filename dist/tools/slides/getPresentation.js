import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getSlidesClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'getPresentation',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: "Get a presentation's slides and element IDs, or one slide by index.",
        parameters: z.object({
            presentationId: z.string(),
            slideIndex: z.number().min(0).optional().describe('0-based; omit for all.'),
        }),
        execute: async (args, { log }) => {
            const slidesApi = await getSlidesClient();
            log.info("Reading presentation:", args.presentationId);

            try {
                const presentation = await slidesApi.presentations.get({
                    presentationId: args.presentationId,
                });

                if (!presentation.data.slides) {
                    throw new UserError('No slides found in presentation');
                }

                const allSlides = presentation.data.slides;
                const slides =
                    args.slideIndex !== undefined ? [allSlides[args.slideIndex]] : allSlides;

                const result = {
                    title: presentation.data.title,
                    presentationId: args.presentationId,
                    totalSlides: allSlides.length,
                    slides: slides.map((slide, idx) => {
                        if (!slide?.objectId) return null;
                        const slideInfo = {
                            index: args.slideIndex ?? idx,
                            objectId: slide.objectId,
                            elements: [],
                        };

                        for (const el of slide.pageElements || []) {
                            if (!el.objectId) continue;
                            if (el.shape?.text) {
                                let text = '';
                                for (const te of el.shape.text.textElements || []) {
                                    if (te.textRun?.content) text += te.textRun.content;
                                }
                                slideInfo.elements.push({
                                    type: 'text',
                                    objectId: el.objectId,
                                    placeholderType: el.shape.placeholder?.type || null,
                                    text: text.trim(),
                                });
                            } else if (el.shape) {
                                slideInfo.elements.push({
                                    type: 'shape',
                                    objectId: el.objectId,
                                    shapeType: el.shape.shapeType || 'Unknown',
                                });
                            } else if (el.image) {
                                slideInfo.elements.push({ type: 'image', objectId: el.objectId });
                            } else if (el.video) {
                                slideInfo.elements.push({ type: 'video', objectId: el.objectId });
                            } else if (el.table) {
                                slideInfo.elements.push({
                                    type: 'table',
                                    objectId: el.objectId,
                                    rows: el.table.rows,
                                    columns: el.table.columns,
                                });
                            }
                        }
                        return slideInfo;
                    }).filter(Boolean),
                };

                return JSON.stringify(result, null, 2);
            } catch (error) {
                if (error instanceof UserError) throw error;
                log.error("Error reading presentation:", error.message || error);
                throw wrapOperationError('read presentation', error, { status: error?.code });
            }
        },
    });
}
