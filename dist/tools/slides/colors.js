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
