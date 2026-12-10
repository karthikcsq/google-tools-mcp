// Request builders, schemas and the catch block shared by the Slides tools.
import { z } from 'zod';
import { wrapOperationError } from '../../errors.js';

const channel = z.number().min(0).max(1).optional();
export const RgbParameter = z.object({ red: channel, green: channel, blue: channel });
export const RgbaParameter = RgbParameter.extend({ alpha: channel });

/** A Slides RGB color from a 0-1 RGBA input; a missing channel is 0. */
export const rgbColor = (color) => ({
    rgbColor: {
        red: color.red || 0,
        green: color.green || 0,
        blue: color.blue || 0,
    },
});

/** A Slides solid fill; alpha defaults to opaque. */
export const solidFill = (color) => ({ color: rgbColor(color), alpha: color.alpha ?? 1 });

/** A createShape request placing `objectId` at the caller's EMU position and size. */
export const createShapeRequest = (objectId, shapeType, args) => ({
    createShape: {
        objectId,
        shapeType,
        elementProperties: {
            pageObjectId: args.pageObjectId,
            size: {
                width: { magnitude: args.width, unit: 'EMU' },
                height: { magnitude: args.height, unit: 'EMU' },
            },
            transform: {
                scaleX: 1,
                scaleY: 1,
                translateX: args.x,
                translateY: args.y,
                unit: 'EMU',
            },
        },
    },
});

/** The Slides catch block: log the cause server-side, surface `The <operation> operation failed.` */
export function slidesFailure(error, log, label, operation) {
    log.error(label, error.message || error);
    return wrapOperationError(operation, error, { status: error?.code });
}
