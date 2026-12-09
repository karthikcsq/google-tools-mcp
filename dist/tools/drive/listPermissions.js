import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'listPermissions',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'List who a Drive file or folder is shared with and their roles.',
        parameters: z.object({
            fileId: z.string(),
        }),
        execute: async (args, { log }) => {
            const drive = await getDriveClient();
            log.info("Listing permissions for file:", args.fileId);
            try {
                const response = await drive.permissions.list({
                    fileId: args.fileId,
                    fields: 'permissions(id,type,role,emailAddress,domain,displayName,allowFileDiscovery,deleted,pendingOwner)',
                    supportsAllDrives: true,
                });
                const permissions = (response.data.permissions || []).map((p) => ({
                    id: p.id,
                    type: p.type,
                    role: p.role,
                    emailAddress: p.emailAddress || null,
                    domain: p.domain || null,
                    displayName: p.displayName || null,
                    allowFileDiscovery: p.allowFileDiscovery ?? null,
                    deleted: p.deleted ?? false,
                    pendingOwner: p.pendingOwner ?? false,
                }));
                return JSON.stringify({ fileId: args.fileId, permissions }, null, 2);
            }
            catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error listing permissions:", error.message || error);
                if (error.code === 404)
                    throw publicError(`File not found (ID: ${args.fileId}).`, error);
                if (error.code === 403)
                    throw publicError('Permission denied. You need access to the file to list its permissions.', error);
throw wrapOperationError('list Drive permissions', error, { status: error?.code });
            }
        },
    });
}
