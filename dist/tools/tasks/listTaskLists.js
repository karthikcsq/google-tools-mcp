import { isPublicError } from '../../errors.js';
import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { getTasksClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'listTaskLists',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'List your Google Tasks lists.',
        parameters: z.object({}),
        execute: async (_args, { log }) => {
            const tasks = await getTasksClient();
            log.info('Listing task lists');

            try {
                const response = await tasks.tasklists.list();
                const lists = response.data.items || [];
                return JSON.stringify(lists.map((l) => ({ id: l.id, title: l.title })));
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error listing task lists:", error.message || error);
                throw toolError(error, 'list task lists', {
                    401: 'Authentication failed. Try logging out and re-authenticating.',
                });
            }
        },
    });
}
