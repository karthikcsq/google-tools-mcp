import { publicError, isPublicError, wrapOperationError, getApiErrorDetail } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'addPermission',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Share a Drive file or folder with a user, group, domain or anyone with the link. Use updatePermission to change a role, removePermission to revoke.',
        parameters: z.object({
            fileId: z.string(),
            type: z
                .enum(['user', 'group', 'domain', 'anyone'])
                .describe('user/group need emailAddress; domain needs domain; anyone = link sharing.'),
            role: z
                .enum(['reader', 'commenter', 'writer', 'fileOrganizer', 'organizer', 'owner'])
                .describe('owner requires transferOwnership.'),
            emailAddress: z
                .string()
                .optional(),
            domain: z
                .string()
                .optional(),
            sendNotificationEmail: z
                .boolean()
                .optional()
                .describe('Default true for user/group.'),
            emailMessage: z
                .string()
                .optional(),
            transferOwnership: z
                .boolean()
                .optional()
                .default(false),
            allowFileDiscovery: z
                .boolean()
                .optional()
                .describe('domain/anyone: searchable (default link-only).'),
        }),
        execute: async (args, { log }) => {
            if ((args.type === 'user' || args.type === 'group') && !args.emailAddress) {
                throw publicError(`emailAddress is required when type is '${args.type}'.`);
            }
            if (args.type === 'domain' && !args.domain) {
                throw publicError("domain is required when type is 'domain'.");
            }
            if (args.role === 'owner' && !args.transferOwnership) {
                throw publicError("Role 'owner' requires transferOwnership=true.");
            }
            const drive = await getDriveClient();
            log.info("Adding permission to", `${args.fileId}: type=${args.type}, role=${args.role}`);
            const requestBody = {
                type: args.type,
                role: args.role,
            };
            if (args.emailAddress) requestBody.emailAddress = args.emailAddress;
            if (args.domain) requestBody.domain = args.domain;
            if (args.allowFileDiscovery !== undefined) {
                requestBody.allowFileDiscovery = args.allowFileDiscovery;
            }
            const defaultNotify = args.type === 'user' || args.type === 'group';
            const sendNotify = args.sendNotificationEmail ?? defaultNotify;
            try {
                const response = await drive.permissions.create({
                    fileId: args.fileId,
                    requestBody,
                    sendNotificationEmail: sendNotify,
                    emailMessage: sendNotify ? args.emailMessage : undefined,
                    transferOwnership: args.transferOwnership,
                    supportsAllDrives: true,
                    fields: 'id,type,role,emailAddress,domain,displayName,allowFileDiscovery,pendingOwner',
                });
                return JSON.stringify(response.data, null, 2);
            }
            catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error adding permission:", error.message || error);
                if (error.code === 404)
                    throw publicError(`File not found (ID: ${args.fileId}).`, error);
                if (error.code === 403)
                    throw publicError('Permission denied. You need writer+ access (or be the owner) to share this file.', error);
                // Drive's structured message explains sharing rejections the
                // status code alone cannot (domain policy, ownership transfer
                // rules, invalid target). It is validated upstream detail and
                // stays caller-visible; without it there is nothing safe to say.
                const detail = getApiErrorDetail(error);
                if (!detail) throw wrapOperationError('add Drive permission', error, { status: error?.code });
                throw publicError('Failed to add permission.', error);
            }
        },
    });
}
