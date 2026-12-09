import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'moveFile',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: 'Move a Drive file or folder. By default adds the new parent and keeps the old ones; removeFromAllParents=true makes it a true move.',
        parameters: z.object({
            fileId: z
                .string(),
            newParentId: z.string().describe('"root" for My Drive.'),
            removeFromAllParents: z
                .boolean()
                .optional()
                .default(false),
        }),
        execute: async (args, { log }) => {
            const drive = await getDriveClient();
            log.info("Moving file", `${args.fileId} to folder ${args.newParentId}`);
            try {
                // First get the current parents
                const fileInfo = await drive.files.get({
                    fileId: args.fileId,
                    fields: 'name,parents',
                    supportsAllDrives: true,
                });
                const fileName = fileInfo.data.name;
                const currentParents = fileInfo.data.parents || [];
                let updateParams = {
                    fileId: args.fileId,
                    addParents: args.newParentId,
                    fields: 'id,name,parents,webViewLink',
                    supportsAllDrives: true,
                };
                if (args.removeFromAllParents && currentParents.length > 0) {
                    updateParams.removeParents = currentParents.join(',');
                }
                const response = await drive.files.update(updateParams);
                const action = args.removeFromAllParents ? 'moved' : 'copied';
                const fileUrl = response.data.webViewLink || `https://drive.google.com/file/d/${response.data.id}/view`;
                return `${fileUrl}\nSuccessfully ${action} "${fileName}" to new location.\nFile ID: ${response.data.id}`;
            }
            catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error moving file:", error.message || error);
                if (error.code === 404)
                    throw publicError('File or destination folder not found. Check the IDs.', error);
                if (error.code === 403)
                    throw publicError('Permission denied. Make sure you have write access to both source and destination.', error);
throw wrapOperationError('move file', error, { status: error?.code });
            }
        },
    });
}
