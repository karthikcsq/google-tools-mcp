import { isPublicError } from '../../errors.js';
import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { getTasksClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'deleteTaskList',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Permanently delete a task list and its tasks.',
        parameters: z.object({
            taskListId: z.string(),
        }),
        execute: async (args, { log }) => {
            const tasks = await getTasksClient();
            log.info("Deleting task list:", args.taskListId);

            try {
                await tasks.tasklists.delete({ tasklist: args.taskListId });
                return JSON.stringify({ deleted: true, taskListId: args.taskListId });
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error deleting task list:", error.message || error);
                throw toolError(error, 'delete task list', {
                    404: `Task list not found (ID: ${args.taskListId}).`,
                    403: 'Permission denied. You can only delete task lists you own.',
                });
            }
        },
    });
}
