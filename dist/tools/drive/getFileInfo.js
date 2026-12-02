import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient } from '../../clients.js';
import { trackRead } from '../../readTracker.js';
import { mintDriveReadHandle } from '../../resourceHandles.js';
export function register(server) {
    server.addTool({
        name: 'getFileInfo',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: "Inspect Drive file metadata and sharing details. " +
            "Use readDriveFile for content or getFilePath for its folder path.",
        parameters: z.object({
            fileId: z.string().describe('The ID of the file to get information about.'),
        }),
        execute: async (args, { log }) => {
            const drive = await getDriveClient();
            log.info("Getting info for file:", args.fileId);
            try {
                const response = await drive.files.get({
                    fileId: args.fileId,
                    fields: 'id,name,description,mimeType,size,createdTime,modifiedTime,webViewLink,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress),shared,parents,trashed,version',
                    supportsAllDrives: true,
                });
                const file = response.data;
                if (!file) {
                    throw publicError(`File with ID ${args.fileId} not found.`);
                }
                const info = {
                    id: file.id,
                    name: file.name,
                    mimeType: file.mimeType,
                    createdTime: file.createdTime,
                    modifiedTime: file.modifiedTime,
                    owner: file.owners?.[0]?.displayName || null,
                    lastModifyingUser: file.lastModifyingUser?.displayName || null,
                    shared: file.shared || false,
                    url: file.webViewLink,
                    description: file.description || null,
                    version: file.version ?? null,
                    parents: file.parents || [],
                    trashed: Boolean(file.trashed),
                };
                // File metadata is sufficient authority for delete only. It is
                // deliberately not used to authorize spreadsheet value writes.
                if (file.id && file.version !== undefined && file.version !== null) {
                    trackRead(file.id, file.modifiedTime ?? null);
                    await mintDriveReadHandle(file.id, file);
                }
                return JSON.stringify(info, null, 2);
            }
            catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error getting file info:", error.message || error);
                if (error.code === 404)
                    throw publicError(`File not found (ID: ${args.fileId}).`, error);
                if (error.code === 403)
                    throw publicError('Permission denied. Make sure you have access to this file.', error);
throw wrapOperationError('get file info', error, { status: error?.code });
            }
        },
    });
}
