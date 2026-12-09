import { getDriveClient } from '../../clients.js';
import { guardMutation } from '../../readTracker.js';
import { beginSheetsStructureMutation } from '../../resourceHandles.js';

export async function beginStructureWrite(args, sheets) {
    return beginSheetsStructureMutation({
        spreadsheetId: args.spreadsheetId,
        readHandle: args.readHandle,
        sheets,
        drive: await getDriveClient(),
        legacyGuard: () => guardMutation(args.spreadsheetId),
    });
}
