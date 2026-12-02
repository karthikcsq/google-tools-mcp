export const additiveExemptions = new Set([
    'createSpreadsheet', // Creates a new file; initial values only affect that file.
    'appendRows', // Inserts rows through values.append with INSERT_ROWS.
    'addSheet', // Creates a new tab.
    'duplicateSheet', // Copies an existing tab into a new tab.
    'addConditionalFormatting', // Inserts a new rule into the rule list.
    'appendTableRows', // Inserts rows with INSERT_ROWS after the table.
    'insertChart', // Adds a new embedded chart.
]);

export function sheetWriteAnnotations(name, idempotentHint = false) {
    return { readOnlyHint: false, destructiveHint: !additiveExemptions.has(name), idempotentHint, openWorldHint: true };
}
