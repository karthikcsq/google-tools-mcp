import { isPublicError } from '../../errors.js';
import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { getDriveClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'getFilePath',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: "Trace a Drive item through its parent folders. " +
            "Use getFileInfo for file metadata.",
        parameters: z.object({
            fileId: z.string(),
        }),
        execute: async (args, { log }) => {
            const drive = await getDriveClient();
            log.info("Getting full path for file:", args.fileId);
            try {
                const pathParts = [];
                let currentId = args.fileId;

                while (currentId) {
                    const response = await drive.files.get({
                        fileId: currentId,
                        fields: 'id,name,parents',
                        supportsAllDrives: true,
                    });
                    const file = response.data;
                    if (!file) break;

                    pathParts.unshift(file.name);

                    if (file.parents && file.parents.length > 0) {
                        currentId = file.parents[0];
                    } else {
                        break;
                    }
                }

                const fullPath = pathParts.join('/');

                return JSON.stringify({ fileId: args.fileId, path: fullPath });
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error getting file path:", error.message || error);
                throw toolError(error, 'get file path', {
                    404: `File not found (ID: ${args.fileId}).`,
                    403: 'Permission denied. Make sure you have access to this file.',
                });
            }
        },
    });
}
