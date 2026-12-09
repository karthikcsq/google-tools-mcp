import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'createFolder',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Create a Drive folder, optionally inside a parent.',
        parameters: z.object({
            name: z.string().min(1),
            parentFolderId: z
                .string()
                .optional()
                .describe('Default Drive root.'),
        }),
        execute: async (args, { log }) => {
            const drive = await getDriveClient();
            log.info("Creating folder \"", `${args.name}" ${args.parentFolderId ? `in parent ${args.parentFolderId}` : 'in root'}`);
            try {
                const folderMetadata = {
                    name: args.name,
                    mimeType: 'application/vnd.google-apps.folder',
                };
                if (args.parentFolderId) {
                    folderMetadata.parents = [args.parentFolderId];
                }
                const response = await drive.files.create({
                    requestBody: folderMetadata,
                    fields: 'id,name,parents,webViewLink',
                    supportsAllDrives: true,
                });
                const folder = response.data;
                return JSON.stringify({
                    id: folder.id,
                    name: folder.name,
                    url: folder.webViewLink,
                }, null, 2);
            }
            catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error creating folder:", error.message || error);
                if (error.code === 404)
                    throw publicError('Parent folder not found. Check the parent folder ID.', error);
                if (error.code === 403)
                    throw publicError('Permission denied. Make sure you have write access to the parent folder.', error);
throw wrapOperationError('create folder', error, { status: error?.code });
            }
        },
    });
}
