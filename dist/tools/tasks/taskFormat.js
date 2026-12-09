/** The task shape every Tasks tool returns. */
export function formatTask(t, taskListId) {
    return {
        id: t.id,
        taskListId,
        title: t.title || '',
        notes: t.notes || null,
        status: t.status,
        due: t.due || null,
        completed: t.completed || null,
    };
}

/** Tasks expects RFC 3339; a bare YYYY-MM-DD becomes midnight UTC. */
export function normalizeDate(value) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${value}T00:00:00.000Z`;
    return value;
}
