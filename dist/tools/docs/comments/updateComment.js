import { publicError, isPublicError, wrapOperationError } from '../../../errors.js';
import { z } from 'zod';
import { getDriveClient } from '../../../clients.js';
import { DocumentIdParameter } from '../../../types.js';
import { priorCommentProjection, refreshTrackedRevisionAfterComment } from './trackedRevision.js';
export function register(server) {
    server.addTool({
        name: 'updateComment',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: "Edit a top-level comment's text in place, keeping its ID. Use resolveComment to resolve.",
        parameters: DocumentIdParameter.extend({
            commentId: z.string().describe('From listComments.'),
            content: z.string().min(1),
        }),
        execute: async (args, { log }) => {
            log.info("Updating comment", `${args.commentId} in doc ${args.documentId}`);
            try {
                const drive = await getDriveClient();
                const before = await priorCommentProjection(args.documentId);
                const response = await drive.comments.update({
                    fileId: args.documentId,
                    commentId: args.commentId,
                    fields: 'id,content,modifiedTime',
                    requestBody: {
                        content: args.content,
                    },
                });
                await refreshTrackedRevisionAfterComment(args.documentId, log, before);
                const docUrl = `https://docs.google.com/document/d/${args.documentId}/edit`;
                return `${docUrl}\nComment ${response.data.id} updated. New modifiedTime: ${response.data.modifiedTime}`;
            }
            catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error updating comment:", error.message || error);
                throw wrapOperationError('update document comment', error, { status: error?.code });
            }
        },
    });
}
