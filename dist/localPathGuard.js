import path from 'node:path';
import { getRequestContext } from './requestContext.js';
import { publicError } from './errors.js';

export async function guardLocalInputPath(filePath, lease) {
    if (getRequestContext()?.transport !== 'http' || !filePath) return;
    if (lease?.editablePath && path.resolve(filePath) === path.resolve(lease.editablePath)) return;
    if (lease) {
        await lease.abort();
        throw publicError('HTTP filePath must be the private working copy returned by the same readHandle.');
    }
    throw publicError('Reading a caller-supplied local file is available only over stdio.');
}
