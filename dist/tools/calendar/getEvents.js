import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getCalendarClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'getEvents',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'Get one event by event_id, or list events in a time range with optional text search. time_min defaults to now, so set it to see past events.',
        parameters: z.object({
            calendar_id: z
                .string()
                .optional()
                .default('primary')
                .describe(`"primary" or a shared calendar's email.`),
            event_id: z
                .string()
                .optional()
                .describe('Overrides the filters.'),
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
                .default(25),
            query: z
                .string()
                .optional(),
            detailed: z
                .boolean()
                .optional()
                .default(false)
                .describe('Include attendees, attachments, conferencing and extended properties.'),
        }),
        execute: async (args, { log }) => {
            const calendar = await getCalendarClient();

            try {
                // Single event fetch
                if (args.event_id) {
                    log.info("Getting event", `${args.event_id} from calendar ${args.calendar_id}`);
                    const response = await calendar.events.get({
                        calendarId: args.calendar_id,
                        eventId: args.event_id,
                    });
                    return JSON.stringify(formatEvent(response.data, true), null, 2);
                }

                // List events
                log.info("Listing events from calendar", args.calendar_id);
                const params = {
                    calendarId: args.calendar_id,
                    maxResults: Math.min(args.max_results, 2500),
                    singleEvents: true,
                    orderBy: 'startTime',
                };

                if (args.time_min) params.timeMin = args.time_min;
                else params.timeMin = new Date().toISOString();

                if (args.time_max) params.timeMax = args.time_max;
                if (args.query) params.q = args.query;

                const response = await calendar.events.list(params);
                const events = response.data.items || [];

                return JSON.stringify(
                    events.map((e) => formatEvent(e, args.detailed)),
                    null,
                    2
                );
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error getting events:", error.message || error);
                if (error.code === 404)
                    throw publicError('Calendar or event not found. Check the calendar_id or event_id.', error);
                if (error.code === 403)
                    throw publicError('Permission denied. The calendar may not be shared with you.', error);
throw wrapOperationError('get calendar events', error, { status: error?.code });
            }
        },
    });
}

function formatEvent(event, detailed) {
    const result = {
        id: event.id,
        summary: event.summary || '(No title)',
        start: event.start?.dateTime || event.start?.date || null,
        end: event.end?.dateTime || event.end?.date || null,
        status: event.status,
        htmlLink: event.htmlLink,
    };

    if (event.location) result.location = event.location;
    if (event.description) result.description = event.description;
    if (event.recurringEventId) result.recurringEventId = event.recurringEventId;

    if (detailed) {
        if (event.attendees?.length) {
            result.attendees = event.attendees.map((a) => ({
                email: a.email,
                displayName: a.displayName || null,
                responseStatus: a.responseStatus,
                organizer: a.organizer || false,
                self: a.self || false,
            }));
        }
        if (event.conferenceData) {
            const entryPoints = event.conferenceData.entryPoints || [];
            result.conferencing = entryPoints.map((ep) => ({
                type: ep.entryPointType,
                uri: ep.uri,
                label: ep.label || null,
            }));
        }
        if (event.attachments?.length) {
            result.attachments = event.attachments.map((a) => ({
                title: a.title,
                fileUrl: a.fileUrl,
                mimeType: a.mimeType,
            }));
        }
        if (event.creator) result.creator = event.creator;
        if (event.organizer) result.organizer = { email: event.organizer.email, displayName: event.organizer.displayName || null };
        result.visibility = event.visibility || 'default';
        result.transparency = event.transparency || 'opaque';
        if (event.reminders) result.reminders = event.reminders;
    }

    return result;
}
