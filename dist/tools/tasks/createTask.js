import { isPublicError } from '../../errors.js';
import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { getTasksClient } from '../../clients.js';
import { formatTask, normalizeDate } from './taskFormat.js';

export function register(server) {
    server.addTool({
        name: 'createTask',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Create a task.',
        parameters: z.object({
            taskListId: z.string(),
            title: z.string(),
            notes: z.string().optional(),
            due: z
                .string()
                .optional()
                .describe('RFC 3339 or YYYY-MM-DD.'),
        }),
        execute: async (args, { log }) => {
            const tasks = await getTasksClient();
            log.info("Creating task \"", `${args.title}" in list: ${args.taskListId}`);

            try {
                const body = { title: args.title };
                if (args.notes) body.notes = args.notes;
                if (args.due) body.due = normalizeDate(args.due);

                const response = await tasks.tasks.insert({ tasklist: args.taskListId, requestBody: body });
                return JSON.stringify(formatTask(response.data, args.taskListId));
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error creating task:", error.message || error);
                throw toolError(error, 'create task', {
                    404: `Task list not found (ID: ${args.taskListId}).`,
                    403: 'Permission denied. Make sure you have access to this task list.',
                });
            }
        },
    });
}
