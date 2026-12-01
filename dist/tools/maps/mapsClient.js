import { UserError, recoveryError, redactDiagnostic, registerSecret, wrapOperationError } from '../../errors.js';

let registeredMapsKey = null;
let unregisterMapsKey = null;

function registerMapsApiKey(apiKey) {
    if (apiKey === registeredMapsKey) return;
    unregisterMapsKey?.();
    registeredMapsKey = apiKey;
    unregisterMapsKey = registerSecret(apiKey);
}

export function getMapsApiKey() {
    const apiKey = process.env.GOOGLE_MAPS_API_KEY;
    if (!apiKey) throw new UserError('Set GOOGLE_MAPS_API_KEY to use Maps tools. This must be a Google Maps Platform API key, separate from Google OAuth.');
    registerMapsApiKey(apiKey);
    return apiKey;
}

// Generic query-string secret patterns (key=, api_key=, apikey=, access_token=, token=),
// so future call sites that embed a credential in a URL are covered even if the exact
// param name changes.
const SECRET_QUERY_PARAM_PATTERN = /([?&](?:key|api[_-]?key|access_token|token)=)[^&\s'"]+/gi;

// Scrubs the live GOOGLE_MAPS_API_KEY value (if set) plus any key-shaped query-string
// parameter out of a string before it can reach a caller-visible UserError. This is the
// single boundary every mapsFetch error path routes through, so no code path (geocoding's
// URL-embedded key, a future endpoint, a raw network error whose message happens to quote
// the failed URL) can leak the credential to the MCP caller or its logs.
export function redactSecrets(text) {
    if (typeof text !== 'string') return text;
    const apiKey = process.env.GOOGLE_MAPS_API_KEY;
    if (apiKey) registerMapsApiKey(apiKey);
    const redacted = redactDiagnostic(text);
    return String(redacted).replace(SECRET_QUERY_PARAM_PATTERN, '$1[REDACTED]');
}

export function mapsApiNameForUrl(url) {
    if (url.startsWith('https://places.googleapis.com/v1/')) return 'Places API (New)';
    if (url.startsWith('https://maps.googleapis.com/maps/api/geocode/')) return 'Geocoding API';
    if (url.startsWith('https://routes.googleapis.com/directions/v2:computeRoutes')) return 'Routes API';
    return 'the Google Maps Platform API';
}

export async function mapsFetch(url, options = {}) {
    let response;
    try { response = await fetch(url, options); }
    // A transport-level failure message is arbitrary internal text (the request
    // URL with its embedded key, resolved hosts, proxy state), so it stays an
    // internal cause. The structured API errors below are the caller-actionable
    // half and still cross the boundary, redacted.
    catch (error) { throw wrapOperationError('Google Maps request', error, { code: error?.code }); }
    let data;
    try { data = await response.json(); } catch { data = null; }
    if (data === null && response.ok) {
        throw new UserError(`Google Maps API returned an unparsable response (HTTP ${response.status}).`);
    }
    const apiStatusError = data?.status && !['OK', 'ZERO_RESULTS'].includes(data.status);
    if (!response.ok || apiStatusError) {
        const status = data?.error?.status || data?.status || response.status;
        const message = data?.error?.message || data?.error_message || response.statusText || 'Unknown error';
        const authorizationFailure = data?.error?.status === 'PERMISSION_DENIED'
            || data?.status === 'REQUEST_DENIED'
            || response.status === 403;
        const displayMessage = authorizationFailure && !/[.!?]$/.test(message) ? `${message}.` : message;
        const guidance = authorizationFailure
            ? ` This usually means the ${mapsApiNameForUrl(url)} is not enabled on the Google Cloud project for GOOGLE_MAPS_API_KEY, or the key has API restrictions that exclude it. Enable it at https://console.cloud.google.com/apis/library and check the key's restrictions at https://console.cloud.google.com/apis/credentials. This key is separate from Google OAuth, so other working tools do not confirm it is configured.`
            : '';
        const publicMessage = redactSecrets(`Google Maps API error (${status}): ${displayMessage}${guidance}`);
        if (!response.ok) {
            const payload = data?.error ?? { message: data?.error_message, status: data?.status };
            throw recoveryError(publicMessage, { response: { status: response.status, data: { error: payload } } });
        }
        throw new UserError(publicMessage);
    }
    return data;
}

export async function placesRequest(url, { method = 'GET', body, fieldMask }) {
    const headers = { 'X-Goog-Api-Key': getMapsApiKey(), 'X-Goog-FieldMask': fieldMask };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return mapsFetch(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

export function formatPlace(place) {
    return { placeId: place.id, name: place.displayName?.text || null, address: place.formattedAddress || null, location: place.location || null, types: place.types || [], rating: place.rating ?? null, userRatingCount: place.userRatingCount ?? null, priceLevel: place.priceLevel || null, googleMapsUri: place.googleMapsUri || null };
}

export function haversineMeters(a, b) {
    const R = 6371000;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(b.latitude - a.latitude);
    const dLng = toRad(b.longitude - a.longitude);
    const lat1 = toRad(a.latitude);
    const lat2 = toRad(b.latitude);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
}

export function withinRadius(places, center, radiusMeters) {
    return places.filter((place) => {
        const loc = place.location;
        if (!loc || typeof loc.latitude !== 'number' || typeof loc.longitude !== 'number') return false;
        return haversineMeters(center, loc) <= radiusMeters;
    });
}

export function dedupePlaces(places, maxResults) {
    const seen = new Set();
    return places.filter((place) => {
        if (!place.placeId || seen.has(place.placeId)) return false;
        seen.add(place.placeId);
        return true;
    }).slice(0, maxResults);
}

export const SEARCH_FIELD_MASK = 'places.id,places.displayName,places.formattedAddress,places.location,places.types,places.rating,places.userRatingCount,places.priceLevel,places.googleMapsUri';
