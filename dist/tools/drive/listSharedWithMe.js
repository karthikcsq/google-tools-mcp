import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'listSharedWithMe',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'List items others shared with you that are not in your Drive. Use listSharedDrives for shared drives.',
        parameters: z.object({
            mimeType: z
                .string()
                .optional()
                .describe('e.g. application/vnd.google-apps.folder.'),
            query: z
                .string()
                .optional()
                .describe('Name contains.'),
            maxResults: z
                .number()
                .int()
                .min(1)
                .max(100)
                .optional()
                .default(50),
            pageToken: z
                .string()
                .optional(),
            orderBy: z
                .enum(['name', 'modifiedTime', 'sharedWithMeTime'])
                .optional()
                .default('sharedWithMeTime'),
        }),
        execute: async (args, { log }) => {
            const drive = await getDriveClient();
            log.info('Listing shared with me');
            try {
                let queryParts = ['sharedWithMe=true', 'trashed=false'];
                if (args.mimeType) {
                    queryParts.push(`mimeType='${args.mimeType}'`);
                }
                if (args.query) {
                    queryParts.push(`name contains '${args.query.replace(/'/g, "\\'")}'`);
                }
                const orderBy = args.orderBy === 'sharedWithMeTime'
                    ? 'sharedWithMeTime desc'
                    : args.orderBy === 'modifiedTime'
                        ? 'modifiedTime desc'
                        : 'name';
                const response = await drive.files.list({
                    q: queryParts.join(' and '),
                    pageSize: args.maxResults,
                    pageToken: args.pageToken || undefined,
                    orderBy,
                    fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,sharedWithMeTime,sharingUser(displayName,emailAddress),webViewLink,owners(displayName))',
                    supportsAllDrives: true,
                    includeItemsFromAllDrives: true,
                });
                const items = response.data.files || [];
                const folders = items
                    .filter((f) => f.mimeType === 'application/vnd.google-apps.folder')
                    .map((f) => ({
                    id: f.id,
                    name: f.name,
                    sharedWithMeTime: f.sharedWithMeTime,
                    sharedBy: f.sharingUser?.displayName || f.owners?.[0]?.displayName || null,
                    sharedByEmail: f.sharingUser?.emailAddress || null,
                }));
                const files = items
                    .filter((f) => f.mimeType !== 'application/vnd.google-apps.folder')
                    .map((f) => ({
                    id: f.id,
                    name: f.name,
                    mimeType: f.mimeType,
                    modifiedTime: f.modifiedTime,
                    sharedWithMeTime: f.sharedWithMeTime,
                    sharedBy: f.sharingUser?.displayName || f.owners?.[0]?.displayName || null,
                    sharedByEmail: f.sharingUser?.emailAddress || null,
                }));
                const result = {
                    folders,
                    files,
                    nextPageToken: response.data.nextPageToken || null,
                    totalCount: items.length,
                };
                return JSON.stringify(result, null, 2);
            }
            catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error listing shared items:", error.message || error);
                if (error.code === 403)
                    throw publicError('Permission denied. Make sure you have the correct Drive API scopes.', error);
throw wrapOperationError('list shared items', error, { status: error?.code });
            }
        },
    });
}
