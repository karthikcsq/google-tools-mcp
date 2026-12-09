import { freeBusyError } from './freeBusyError.js';
import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getCalendarClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'getBusy',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: "List busy intervals for calendars or people's emails across your org, without event details. Use getFree for open slots.",
        parameters: z.object({
            time_min: z
                .string()
                .describe('RFC 3339.'),
            time_max: z
                .string()
                .describe('RFC 3339.'),
            calendar_ids: z
                .array(z.string())
                .optional()
                .default(['primary']),
        }),
        execute: async (args, { log }) => {
            const calendar = await getCalendarClient();
            log.info("Checking busy times for", args.calendar_ids.join(', '));

            try {
                const response = await calendar.freebusy.query({
                    requestBody: {
                        timeMin: args.time_min,
                        timeMax: args.time_max,
                        items: args.calendar_ids.map((id) => ({ id })),
                    },
                });

                const calendars = response.data.calendars || {};
                const results = {};

                for (const [calId, data] of Object.entries(calendars)) {
                    if (data.errors?.length) {
                        results[calId] = {
                            error: freeBusyError(data.errors[0]?.reason),
                            busy: [],
                        };
                    } else {
                        results[calId] = {
                            busy: (data.busy || []).map((block) => ({
                                start: block.start,
                                end: block.end,
                            })),
                        };
                    }
                }

                return JSON.stringify(results, null, 2);
            } catch (error) {
                if (isPublicError(error)) throw error;
                log.error("Error querying freebusy:", error.message || error);
throw wrapOperationError('query busy calendar times', error, { status: error?.code });
            }
        },
    });
}
