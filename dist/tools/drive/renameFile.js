import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'renameFile',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: 'Renames a file or folder in Google Drive. Returns the updated file info.',
        parameters: z.object({
            fileId: z
                .string()
                .describe('The file or folder ID from a Google Drive URL or a previous tool result.'),
            newName: z.string().min(1).describe('New name for the file or folder.'),
        }),
        execute: async (args, { log }) => {
            const drive = await getDriveClient();
            log.info("Renaming file", `${args.fileId} to "${args.newName}"`);
            try {
                const response = await drive.files.update({
                    fileId: args.fileId,
                    requestBody: {
                        name: args.newName,
                    },
                    fields: 'id,name,webViewLink',
                    supportsAllDrives: true,
                });
                const file = response.data;
                return `Successfully renamed to "${file.name}" (ID: ${file.id})\nLink: ${file.webViewLink}`;
            }
            catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error renaming file:", error.message || error);
                if (error.code === 404)
                    throw publicError('File not found. Check the file ID.', error);
                if (error.code === 403)
                    throw publicError('Permission denied. Make sure you have write access to this file.', error);
throw wrapOperationError('rename file', error, { status: error?.code });
            }
        },
    });
}
