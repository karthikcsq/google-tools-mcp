const reasons = new Map([
    ['notFound', 'Calendar not found.'],
    ['groupTooBig', 'The group has too many members.'],
    ['tooManyCalendarsRequested', 'Too many calendars were requested.'],
    ['internalError', 'Google could not retrieve availability. Retry after a delay.'],
]);

export function freeBusyError(reason) {
    return reasons.get(reason) ?? 'Calendar availability is unavailable.';
}
