import { isPublicError } from '../../errors.js';
import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { getDriveClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'renameFile',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: 'Rename a Drive file or folder.',
        parameters: z.object({
            fileId: z
                .string(),
            newName: z.string().min(1),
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
                throw toolError(error, 'rename file', {
                    404: 'File not found. Check the file ID.',
                    403: 'Permission denied. Make sure you have write access to this file.',
                });
            }
        },
    });
}
