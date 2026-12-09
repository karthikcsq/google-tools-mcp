import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'updateRevision',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: 'Pin a revision to keep forever (binary files) or set Docs/Slides publishing.',
        parameters: z.object({
            fileId: z.string(),
            revisionId: z.string().describe('From listRevisions.'),
            keepForever: z.boolean().optional().describe('Binary files only.'),
            published: z.boolean().optional().describe('Docs and Slides only.'),
            publishAuto: z.boolean().optional().describe('Docs and Slides only.'),
        }),
        execute: async (args, { log }) => {
            const drive = await getDriveClient();
            log.info("Updating revision", `${args.revisionId} for file: ${args.fileId}`);
            const body = {};
            if (args.keepForever !== undefined) body.keepForever = args.keepForever;
            if (args.published !== undefined) body.published = args.published;
            if (args.publishAuto !== undefined) body.publishAuto = args.publishAuto;
            if (Object.keys(body).length === 0) {
                throw publicError('No fields to update. Provide at least one of: keepForever, published, publishAuto.');
            }
            try {
                const response = await drive.revisions.update({
                    fileId: args.fileId,
                    revisionId: args.revisionId,
                    fields: 'id,keepForever,published,publishAuto,modifiedTime',
                    requestBody: body,
                });
                const r = response.data;
                return JSON.stringify({
                    revisionId: r.id,
                    modifiedTime: r.modifiedTime,
                    keepForever: r.keepForever || false,
                    published: r.published || false,
                    publishAuto: r.publishAuto || false,
                });
            }
            catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error updating revision:", error.message || error);
                if (error.code === 404)
                    throw publicError(`File or revision not found (fileId: ${args.fileId}, revisionId: ${args.revisionId}).`, error);
                if (error.code === 403)
                    throw publicError('Permission denied. You need edit access to update revisions.', error);
throw wrapOperationError('update Drive revision', error, { status: error?.code });
            }
        },
    });
}
