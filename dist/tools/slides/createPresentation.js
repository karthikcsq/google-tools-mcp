import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getSlidesClient, getDriveClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'createPresentation',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Create a Slides presentation with TITLE_AND_BODY slides.',
        parameters: z.object({
            name: z.string(),
            slides: z
                .array(
                    z.object({
                        title: z.string(),
                        content: z.string(),
                    }),
                )
                .min(1),
            parentFolderId: z.string().optional(),
        }),
        execute: async (args, { log }) => {
            const slides = await getSlidesClient();
            const drive = await getDriveClient();
            log.info("Creating presentation:", args.name);

            try {
                // Create the presentation
                const presentation = await slides.presentations.create({
                    requestBody: { title: args.name },
                });
                const presentationId = presentation.data.presentationId;

                // Move to folder if specified
                if (args.parentFolderId) {
                    await drive.files.update({
                        fileId: presentationId,
                        addParents: args.parentFolderId,
                        removeParents: 'root',
                        supportsAllDrives: true,
                    });
                }

                // Create each slide and populate content
                for (const slide of args.slides) {
                    const slideObjectId = `slide_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
                    await slides.presentations.batchUpdate({
                        presentationId,
                        requestBody: {
                            requests: [
                                {
                                    createSlide: {
                                        objectId: slideObjectId,
                                        slideLayoutReference: { predefinedLayout: 'TITLE_AND_BODY' },
                                    },
                                },
                            ],
                        },
                    });

                    // Get the slide to find placeholder IDs
                    const slidePage = await slides.presentations.pages.get({
                        presentationId,
                        pageObjectId: slideObjectId,
                    });

                    let titleId = '';
                    let bodyId = '';
                    for (const el of slidePage.data.pageElements || []) {
                        if (el.shape?.placeholder?.type === 'TITLE') titleId = el.objectId;
                        else if (el.shape?.placeholder?.type === 'BODY') bodyId = el.objectId;
                    }

                    const insertRequests = [];
                    if (titleId) insertRequests.push({ insertText: { objectId: titleId, text: slide.title, insertionIndex: 0 } });
                    if (bodyId) insertRequests.push({ insertText: { objectId: bodyId, text: slide.content, insertionIndex: 0 } });

                    if (insertRequests.length > 0) {
                        await slides.presentations.batchUpdate({
                            presentationId,
                            requestBody: { requests: insertRequests },
                        });
                    }
                }

                return JSON.stringify(
                    {
                        presentationId,
                        title: args.name,
                        link: `https://docs.google.com/presentation/d/${presentationId}`,
                        slidesCreated: args.slides.length,
                    },
                    null,
                    2,
                );
            } catch (error) {
                log.error("Error creating presentation:", error.message || error);
                if (error.code === 401) throw new UserError('Authentication failed. Try logging out and re-authenticating.', error);
                throw wrapOperationError('create presentation', error, { status: error?.code });
            }
        },
    });
}
