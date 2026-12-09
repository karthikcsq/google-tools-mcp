import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getCalendarClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'manageCalendar',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Create, update (name, timezone, description) or delete a calendar you own.',
        parameters: z.object({
            action: z.enum(['create', 'update', 'delete']),
            calendar_id: z
                .string()
                .optional()
                .describe('Required for update and delete; not primary.'),
            summary: z
                .string()
                .optional()
                .describe('Required for create.'),
            description: z
                .string()
                .optional()
                .describe('Calendar description.'),
            timezone: z
                .string()
                .optional(),
        }),
        execute: async (args, { log }) => {
            const calendar = await getCalendarClient();

            try {
                if (args.action === 'create') {
                    if (!args.summary) throw publicError('summary is required for create.');
                    log.info("Creating calendar \"", `${args.summary}"`);

                    const body = { summary: args.summary };
                    if (args.description) body.description = args.description;
                    if (args.timezone) body.timeZone = args.timezone;

                    const response = await calendar.calendars.insert({ requestBody: body });
                    return JSON.stringify(
                        {
                            success: true,
                            action: 'created',
                            id: response.data.id,
                            summary: response.data.summary,
                            timeZone: response.data.timeZone,
                        },
                        null,
                        2
                    );
                }

                if (args.action === 'update') {
                    if (!args.calendar_id) throw publicError('calendar_id is required for update.');
                    log.info("Updating calendar", args.calendar_id);

                    // Fetch existing to preserve fields
                    const existing = await calendar.calendars.get({
                        calendarId: args.calendar_id,
                    });

                    const body = {
                        summary: args.summary || existing.data.summary,
                        description:
                            args.description !== undefined
                                ? args.description
                                : existing.data.description,
                        timeZone: args.timezone || existing.data.timeZone,
                    };

                    const response = await calendar.calendars.update({
                        calendarId: args.calendar_id,
                        requestBody: body,
                    });

                    return JSON.stringify(
                        {
                            success: true,
                            action: 'updated',
                            id: response.data.id,
                            summary: response.data.summary,
                            timeZone: response.data.timeZone,
                        },
                        null,
                        2
                    );
                }

                if (args.action === 'delete') {
                    if (!args.calendar_id) throw publicError('calendar_id is required for delete.');
                    if (args.calendar_id === 'primary')
                        throw publicError('Cannot delete the primary calendar.');
                    log.info("Deleting calendar", args.calendar_id);

                    await calendar.calendars.delete({ calendarId: args.calendar_id });
                    return JSON.stringify({
                        success: true,
                        action: 'deleted',
                        id: args.calendar_id,
                        message: `Calendar ${args.calendar_id} deleted.`,
                    });
                }

                throw publicError(`Unknown action: ${args.action}`);
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error in manageCalendar (", `${args.action}): ${error.message || error}`);
                if (error.code === 404)
                    throw publicError('Calendar not found. Check the calendar_id.', error);
                if (error.code === 403)
                    throw publicError('Permission denied. You can only modify calendars you own.', error);
                throw wrapOperationError('manage calendar', error, { status: error?.code });
            }
        },
    });
}
