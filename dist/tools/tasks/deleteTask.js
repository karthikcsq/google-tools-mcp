import { isPublicError } from '../../errors.js';
import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { getTasksClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'deleteTask',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Permanently delete a task.',
        parameters: z.object({
            taskListId: z.string(),
            taskId: z.string(),
        }),
        execute: async (args, { log }) => {
            const tasks = await getTasksClient();
            log.info("Deleting task", `${args.taskId} from list: ${args.taskListId}`);

            try {
                await tasks.tasks.delete({ tasklist: args.taskListId, task: args.taskId });
                return JSON.stringify({ deleted: true, taskId: args.taskId, taskListId: args.taskListId });
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error deleting task:", error.message || error);
                throw toolError(error, 'delete task', {
                    404: `Task not found (taskId: ${args.taskId}, listId: ${args.taskListId}).`,
                    403: 'Permission denied. Make sure you have access to this task.',
                });
            }
        },
    });
}
