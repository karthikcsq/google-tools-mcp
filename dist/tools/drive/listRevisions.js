import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'listRevisions',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: "List a Drive file's revisions with ID, modifier, time and keep-forever flag.",
        parameters: z.object({
            fileId: z.string(),
        }),
        execute: async (args, { log }) => {
            const drive = await getDriveClient();
            log.info("Listing revisions for file:", args.fileId);
            try {
                const revisions = [];
                let pageToken;
                do {
                    const response = await drive.revisions.list({
                        fileId: args.fileId,
                        fields: 'nextPageToken,revisions(id,modifiedTime,lastModifyingUser(displayName,emailAddress),keepForever,published,size)',
                        pageSize: 200,
                        ...(pageToken ? { pageToken } : {}),
                    });
                    const page = response.data.revisions || [];
                    revisions.push(...page);
                    pageToken = response.data.nextPageToken;
                } while (pageToken);
                const result = revisions.map((r, i) => ({
                    revisionId: r.id,
                    index: i + 1,
                    modifiedTime: r.modifiedTime,
                    modifiedBy: r.lastModifyingUser?.displayName || null,
                    modifiedByEmail: r.lastModifyingUser?.emailAddress || null,
                    keepForever: r.keepForever || false,
                    published: r.published || false,
                    sizeBytes: r.size ? parseInt(r.size, 10) : null,
                }));
                return JSON.stringify({ total: result.length, revisions: result }, null, 2);
            }
            catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error listing revisions:", error.message || error);
                if (error.code === 404)
                    throw publicError(`File not found (ID: ${args.fileId}).`, error);
                if (error.code === 403)
                    throw publicError('Permission denied. Make sure you have access to this file.', error);
throw wrapOperationError('list Drive revisions', error, { status: error?.code });
            }
        },
    });
}
