import { publicError, isPublicError, wrapOperationError } from '../../../errors.js';
import { z } from 'zod';
import { getDriveClient } from '../../../clients.js';
import { DocumentIdParameter } from '../../../types.js';
import { priorCommentProjection, refreshTrackedRevisionAfterComment } from './trackedRevision.js';
export function register(server) {
    server.addTool({
        name: 'replyToComment',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Adds a reply to an existing comment thread. Use listComments or getComment to find the comment ID.',
        parameters: DocumentIdParameter.extend({
            commentId: z.string().describe('The ID of the comment to reply to'),
            content: z.string().min(1).describe('The text content of the reply.'),
        }),
        execute: async (args, { log }) => {
            log.info("Adding reply to comment", `${args.commentId} in doc ${args.documentId}`);
            try {
                const drive = await getDriveClient();
                const before = await priorCommentProjection(args.documentId);
                const response = await drive.replies.create({
                    fileId: args.documentId,
                    commentId: args.commentId,
                    fields: 'id,content,author,createdTime',
                    requestBody: {
                        content: args.content,
                    },
                });
                await refreshTrackedRevisionAfterComment(args.documentId, log, before);
                const docUrl = `https://docs.google.com/document/d/${args.documentId}/edit`;
                return `${docUrl}\nReply added successfully. Reply ID: ${response.data.id}`;
            }
            catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error adding reply:", error.message || error);
throw wrapOperationError('reply to document comment', error, { status: error?.code });
            }
        },
    });
}
