import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getCalendarClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'moveEvent',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description:
            'Moves an event from one calendar to another. The event is removed from the source calendar and added to the destination.',
        parameters: z.object({
            event_id: z.string().describe('The event ID to move.'),
            source_calendar_id: z
                .string()
                .optional()
                .default('primary')
                .describe('Calendar ID the event is currently in. Defaults to "primary".'),
            destination_calendar_id: z
                .string()
                .describe('Calendar ID to move the event to.'),
            send_updates: z
                .enum(['all', 'externalOnly', 'none'])
                .optional()
                .default('all')
                .describe('Who to send email notifications to: "all" = all attendees (default), "externalOnly" = non-Google Calendar attendees only, "none" = no emails.'),
        }),
        execute: async (args, { log }) => {
            const calendar = await getCalendarClient();
            log.info(
                "Moving event", `${args.event_id} from ${args.source_calendar_id} to ${args.destination_calendar_id}`
            );

            try {
                const response = await calendar.events.move({
                    calendarId: args.source_calendar_id,
                    eventId: args.event_id,
                    destination: args.destination_calendar_id,
                    sendUpdates: args.send_updates,
                });

                const event = response.data;
                return JSON.stringify(
                    {
                        success: true,
                        id: event.id,
                        summary: event.summary,
                        movedTo: args.destination_calendar_id,
                        htmlLink: event.htmlLink,
                    },
                    null,
                    2
                );
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error moving event:", error.message || error);
                if (error.code === 404)
                    throw publicError(
                        'Event or calendar not found. Check the event_id and calendar IDs.', error
                    );
                if (error.code === 403)
                    throw publicError(
                        'Permission denied. You need edit access to both source and destination calendars.', error
                    );
throw wrapOperationError('move calendar event', error, { status: error?.code });
            }
        },
    });
}
