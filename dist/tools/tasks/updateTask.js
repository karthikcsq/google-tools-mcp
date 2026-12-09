import { isPublicError } from '../../errors.js';
import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { getTasksClient } from '../../clients.js';
import { formatTask, normalizeDate } from './taskFormat.js';

export function register(server) {
    server.addTool({
        name: 'updateTask',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Update a task; omitted fields are unchanged.',
        parameters: z.object({
            taskListId: z.string(),
            taskId: z.string(),
            title: z.string().optional(),
            notes: z.string().optional(),
            due: z
                .string()
                .optional()
                .describe('RFC 3339 or YYYY-MM-DD.'),
            status: z
                .enum(['needsAction', 'completed'])
                .optional(),
        }),
        execute: async (args, { log }) => {
            const tasks = await getTasksClient();
            log.info("Updating task", `${args.taskId} in list: ${args.taskListId}`);

            try {
                const body = {};
                if (args.title !== undefined) body.title = args.title;
                if (args.notes !== undefined) body.notes = args.notes;
                if (args.due !== undefined) body.due = normalizeDate(args.due);
                if (args.status !== undefined) {
                    body.status = args.status;
                    if (args.status === 'completed') body.completed = new Date().toISOString();
                }

                const response = await tasks.tasks.patch({
                    tasklist: args.taskListId,
                    task: args.taskId,
                    requestBody: body,
                });
                return JSON.stringify(formatTask(response.data, args.taskListId));
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error updating task:", error.message || error);
                throw toolError(error, 'update task', {
                    404: `Task not found (taskId: ${args.taskId}, listId: ${args.taskListId}).`,
                    403: 'Permission denied. Make sure you have access to this task.',
                });
            }
        },
    });
}
