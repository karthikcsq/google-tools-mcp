import { UserError } from '../../errors.js';
import { z } from 'zod';
import { getSlidesClient } from '../../clients.js';
import { slidesFailure } from './builders.js';

// The slide's speaker-notes shape id and element; throws when slideIndex is past the last slide.
async function speakerNotesShape(slidesApi, args) {
    const presentation = await slidesApi.presentations.get({ presentationId: args.presentationId });
    const allSlides = presentation.data.slides || [];
    if (args.slideIndex >= allSlides.length) {
        throw new UserError(`Slide index ${args.slideIndex} out of range (presentation has ${allSlides.length} slides)`);
    }
    const notesPage = allSlides[args.slideIndex].slideProperties?.notesPage;
    const notesObjectId = notesPage?.notesProperties?.speakerNotesObjectId;
    return { notesObjectId, notesElement: notesPage?.pageElements?.find((el) => el.objectId === notesObjectId) };
}

export function register(server) {
    // --- Get speaker notes ---
    server.addTool({
        name: 'getSpeakerNotes',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: "Get a slide's speaker notes.",
        parameters: z.object({
            presentationId: z.string(),
            slideIndex: z.number().min(0).describe('0-based.'),
        }),
        execute: async (args, { log }) => {
            const slidesApi = await getSlidesClient();

            try {
                const { notesObjectId, notesElement } = await speakerNotesShape(slidesApi, args);

                if (!notesObjectId) {
                    return JSON.stringify({ slideIndex: args.slideIndex, notes: '' });
                }

                let notesText = '';
                if (notesElement?.shape?.text?.textElements) {
                    for (const te of notesElement.shape.text.textElements) {
                        if (te.textRun?.content) notesText += te.textRun.content;
                    }
                }

                return JSON.stringify({ slideIndex: args.slideIndex, notes: notesText.trim() });
            } catch (error) {
                if (error instanceof UserError) throw error;
                throw slidesFailure(error, log, "Error getting speaker notes:", 'get speaker notes');
            }
        },
    });

    // --- Update speaker notes ---
    server.addTool({
        name: 'updateSpeakerNotes',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: "Replace a slide's speaker notes.",
        parameters: z.object({
            presentationId: z.string(),
            slideIndex: z.number().min(0).describe('0-based.'),
            notes: z.string(),
        }),
        execute: async (args, { log }) => {
            const slidesApi = await getSlidesClient();

            try {
                const { notesObjectId, notesElement } = await speakerNotesShape(slidesApi, args);

                if (!notesObjectId) {
                    throw new UserError('This slide does not have a speaker notes object.');
                }

                const hasExistingText = notesElement?.shape?.text?.textElements?.some((el) => el.textRun?.content);

                const requests = [];
                if (hasExistingText) {
                    requests.push({ deleteText: { objectId: notesObjectId, textRange: { type: 'ALL' } } });
                }
                requests.push({ insertText: { objectId: notesObjectId, text: args.notes, insertionIndex: 0 } });

                await slidesApi.presentations.batchUpdate({
                    presentationId: args.presentationId,
                    requestBody: { requests },
                });

                return JSON.stringify({ success: true, message: `Updated speaker notes for slide ${args.slideIndex}` });
            } catch (error) {
                if (error instanceof UserError) throw error;
                throw slidesFailure(error, log, "Error updating speaker notes:", 'update speaker notes');
            }
        },
    });
}
