export async function resolve(specifier, context, nextResolve) {
    const result = await nextResolve(specifier, context);
    if (/\/dist\/tools\/(?!index\.js$|catalog\.js$|legacyAliases\.js$)/.test(result.url)
        || /\/node_modules\/(?:googleapis|google-auth-library|@googleapis)\//.test(result.url)
        || /\/dist\/(?:auth|clients)\.js$/.test(result.url)) {
        throw new Error('Heavy module imported during tool discovery: ' + result.url);
    }
    return result;
}
