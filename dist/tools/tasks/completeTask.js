import { isPublicError } from '../../errors.js';
import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { getTasksClient } from '../../clients.js';
import { formatTask } from './taskFormat.js';

export function register(server) {
    server.addTool({
        name: 'completeTask',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Mark a task completed.',
        parameters: z.object({
            taskListId: z.string(),
            taskId: z.string(),
        }),
        execute: async (args, { log }) => {
            const tasks = await getTasksClient();
            log.info("Completing task", `${args.taskId} in list: ${args.taskListId}`);

            try {
                const response = await tasks.tasks.patch({
                    tasklist: args.taskListId,
                    task: args.taskId,
                    requestBody: { status: 'completed', completed: new Date().toISOString() },
                });
                return JSON.stringify(formatTask(response.data, args.taskListId));
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error completing task:", error.message || error);
                throw toolError(error, 'complete task', {
                    404: `Task not found (taskId: ${args.taskId}, listId: ${args.taskListId}).`,
                    403: 'Permission denied. Make sure you have access to this task.',
                });
            }
        },
    });
}
