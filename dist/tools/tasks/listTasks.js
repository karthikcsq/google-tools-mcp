import { isPublicError } from '../../errors.js';
import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { getTasksClient } from '../../clients.js';
import { formatTask, normalizeDate } from './taskFormat.js';

export function register(server) {
    server.addTool({
        name: 'listTasks',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'List tasks in a list, optionally by completion or due range.',
        parameters: z.object({
            taskListId: z.string(),
            showCompleted: z
                .boolean()
                .optional(),
            dueMin: z
                .string()
                .optional()
                .describe('RFC 3339 or YYYY-MM-DD.'),
            dueMax: z
                .string()
                .optional()
                .describe('RFC 3339 or YYYY-MM-DD.'),
        }),
        execute: async (args, { log }) => {
            const tasks = await getTasksClient();
            const showCompleted = args.showCompleted ?? true;
            log.info("Listing tasks in list:", args.taskListId);

            try {
                const params = {
                    tasklist: args.taskListId,
                    showCompleted,
                    showHidden: showCompleted,
                };
                if (args.dueMin) params.dueMin = normalizeDate(args.dueMin);
                if (args.dueMax) params.dueMax = normalizeDate(args.dueMax);

                const response = await tasks.tasks.list(params);
                const items = response.data.items || [];
                return JSON.stringify(items.map((t) => formatTask(t, args.taskListId)));
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error listing tasks:", error.message || error);
                throw toolError(error, 'list tasks', {
                    404: `Task list not found (ID: ${args.taskListId}).`,
                    403: 'Permission denied. Make sure you have access to this task list.',
                });
            }
        },
    });
}
