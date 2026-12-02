export async function resolve(specifier, context, nextResolve) {
    const result = await nextResolve(specifier, context);
    if (/\/dist\/(?:tools\/(?:drive|extras|docs|utils|sheets|gmail|calendar|forms|slides|tasks|maps)\/|(?:auth|clients)\.js$)|\/node_modules\/@googleapis\//.test(result.url)) {
        throw new Error('Heavy module imported during tool discovery: ' + result.url);
    }
    return result;
}
