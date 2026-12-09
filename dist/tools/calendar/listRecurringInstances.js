import { isPublicError } from '../../errors.js';
import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { getCalendarClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'listRecurringEventInstances',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'List occurrences of a recurring event; each has its own event_id for manageEvent (e.g. cancel one meeting). time_min defaults to now.',
        parameters: z.object({
            calendar_id: z
                .string()
                .optional()
                .default('primary'),
            event_id: z
                .string()
                .describe('Parent recurring event ID.'),
            time_min: z
                .string()
                .optional()
                .describe('RFC 3339; default now.'),
            time_max: z
                .string()
                .optional()
                .describe('RFC 3339.'),
            max_results: z
                .number()
                .optional()
                .default(10),
        }),
        execute: async (args, { log }) => {
            const calendar = await getCalendarClient();
            log.info("Listing instances of recurring event", args.event_id);

            try {
                const params = {
                    calendarId: args.calendar_id,
                    eventId: args.event_id,
                    maxResults: args.max_results,
                };

                if (args.time_min) params.timeMin = args.time_min;
                else params.timeMin = new Date().toISOString();

                if (args.time_max) params.timeMax = args.time_max;

                const response = await calendar.events.instances(params);
                const instances = response.data.items || [];

                const results = instances.map((event) => ({
                    id: event.id,
                    summary: event.summary || '(No title)',
                    start: event.start?.dateTime || event.start?.date,
                    end: event.end?.dateTime || event.end?.date,
                    status: event.status,
                    recurringEventId: event.recurringEventId,
                    htmlLink: event.htmlLink,
                }));

                return JSON.stringify(results);
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error listing recurring instances:", error.message || error);
                throw toolError(error, 'list recurring instances', {
                    404: 'Recurring event not found. Check the event_id — it should be the parent recurring event ID.',
                    400: 'The specified event_id does not appear to be a recurring event.',
                });
            }
        },
    });
}
