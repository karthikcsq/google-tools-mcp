import { isPublicError, publicError, wrapOperationError } from '../errors.js';

/**
 * The error a tool's catch block throws (CONTRIBUTING.md, "The error boundary"): a caller-safe error
 * as is, a known numeric HTTP status as its fixed sentence (the cause stays private), and anything
 * else as `The <operation> operation failed.`
 */
export function toolError(error, operation, statusMessages = {}) {
    if (isPublicError(error)) return error;
    if (typeof error?.code === 'number' && Object.hasOwn(statusMessages, error.code)) {
        return publicError(statusMessages[error.code], error);
    }
    return wrapOperationError(operation, error, { status: error?.code });
}
