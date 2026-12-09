import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { UserError } from '../dist/errors.js';
import { mapsApiNameForUrl, mapsFetch } from '../dist/tools/maps/mapsClient.js';

function createMockServer() {
    const tools = new Map();
    return { addTool(tool) { tools.set(tool.name, tool); }, getTools() { return tools; } };
}

function response(body, { ok = true, status = 200, statusText = 'OK' } = {}) {
    return { ok, status, statusText, json: jest.fn().mockResolvedValue(body) };
}

const FORBIDDEN = { ok: false, status: 403, statusText: 'Forbidden' };
const unparsable = (init) => ({ ...init, json: jest.fn().mockRejectedValue(new SyntaxError('Unexpected end of JSON input')) });

/** Set the API key and answer every fetch with `body`. */
function serve(body, init) {
    process.env.GOOGLE_MAPS_API_KEY = 'test-key';
    global.fetch = jest.fn().mockResolvedValue(response(body, init));
}

const rejectionOf = (promise) => promise.then(() => undefined, (error) => error);

let tools;
const run = async (name, args) => JSON.parse(await tools.get(name).execute(args));
beforeAll(async () => {
    const server = createMockServer();
    const { registerMapsTools } = await import('../dist/tools/maps/index.js');
    registerMapsTools(server);
    tools = server.getTools();
});

afterEach(() => {
    delete process.env.GOOGLE_MAPS_API_KEY;
    jest.restoreAllMocks();
});

describe('Maps tools', () => {
    it.each([
        ['https://places.googleapis.com/v1/places:searchText', 'Places API (New)'],
        ['https://maps.googleapis.com/maps/api/geocode/json?address=123+Main', 'Geocoding API'],
        ['https://routes.googleapis.com/directions/v2:computeRoutes', 'Routes API'],
        ['https://example.com/unknown', 'the Google Maps Platform API'],
    ])('names the Maps API for %s', (url, apiName) => {
        expect(mapsApiNameForUrl(url)).toBe(apiName);
    });

    it.each([
        ['a Places API (New) permission denial without dropping its status', 'https://places.googleapis.com/v1/places:searchText',
            response({ error: { status: 'PERMISSION_DENIED', message: 'API not enabled' } }, FORBIDDEN), 'PERMISSION_DENIED', 'Places API (New)'],
        ['a legacy Geocoding API request denial', 'https://maps.googleapis.com/maps/api/geocode/json?address=123+Main',
            response({ status: 'REQUEST_DENIED', error_message: 'private upstream payload' }), 'REQUEST_DENIED', 'Geocoding API'],
        ['a bare Routes API HTTP 403', 'https://routes.googleapis.com/directions/v2:computeRoutes',
            unparsable(FORBIDDEN), '403', 'Routes API'],
    ])('guides %s', async (_label, url, reply, status, apiName) => {
        global.fetch = jest.fn().mockResolvedValue(reply);
        const thrown = await rejectionOf(mapsFetch(url));
        expect(thrown.message).toBe(
            `Google Maps API error (${status}). This usually means the ${apiName} is not enabled on the Google Cloud project for GOOGLE_MAPS_API_KEY, or the key has API restrictions that exclude it. Enable it at https://console.cloud.google.com/apis/library and check the key's restrictions at https://console.cloud.google.com/apis/credentials. This key is separate from Google OAuth, so other working tools do not confirm it is configured.`,
        );
        expect(thrown.message).not.toContain('private upstream payload');
    });

    it('keeps non-authorization API errors byte-identical to main', async () => {
        global.fetch = jest.fn()
            .mockResolvedValueOnce(response(
                { status: 'OVER_QUERY_LIMIT', error_message: 'Daily quota exceeded' },
                { ok: false, status: 429, statusText: 'Too Many Requests' },
            ))
            .mockResolvedValueOnce(response(null, { ok: false, status: 500, statusText: 'Internal Server Error' }));
        await expect(mapsFetch('https://places.googleapis.com/v1/places:searchText')).rejects.toThrow(
            'Google Maps API error (OVER_QUERY_LIMIT).',
        );
        await expect(mapsFetch('https://places.googleapis.com/v1/places:searchText')).rejects.toThrow(
            'Google Maps API error (500).',
        );
    });

    it('sends the API key and a narrow Places field mask', async () => {
        serve({ places: [] });
        await tools.get('mapsSearchPlaces').execute({ query: 'coffee', maxResults: 10 });
        const options = global.fetch.mock.calls[0][1];
        expect(options.headers['X-Goog-Api-Key']).toBe('test-key');
        expect(options.headers['X-Goog-FieldMask']).toContain('places.id');
        expect(options.headers['X-Goog-FieldMask']).not.toContain('*');
    });

    it('dedupes nearby places by place ID', async () => {
        serve({ places: [{ id: 'one' }, { id: 'one' }, { id: 'two' }] });
        const result = await run('mapsSearchNearby', { latitude: 40, longitude: -86, radiusMeters: 1000, maxResults: 2 });
        expect(result.map((place) => place.placeId)).toEqual(['one', 'two']);
    });

    it('fails at call time with a clear UserError when the key is missing', async () => {
        const thrown = await rejectionOf(tools.get('mapsPlaceDetails').execute({ placeId: 'abc' }));
        expect(thrown).toEqual(expect.any(UserError));
        expect(thrown.message).toContain('Set GOOGLE_MAPS_API_KEY to use Maps tools');
    });

    it('maps Google error status and message to UserError', async () => {
        serve({ error: { status: 'PERMISSION_DENIED', message: 'API not enabled' } }, FORBIDDEN);
        await expect(tools.get('mapsSearchPlaces').execute({ query: 'coffee', maxResults: 10 })).rejects.toThrow('Google Maps API error (PERMISSION_DENIED).');
    });

    it('throws a clear UserError instead of a raw crash when a 200 response body is not valid JSON', async () => {
        process.env.GOOGLE_MAPS_API_KEY = 'test-key';
        global.fetch = jest.fn().mockResolvedValue(unparsable({ ok: true, status: 200, statusText: 'OK' }));
        await expect(tools.get('mapsSearchPlaces').execute({ query: 'coffee', maxResults: 10 })).rejects.toThrow(/unparsable response/);
    });

    it('shapes geocode query parameters', async () => {
        serve({ status: 'OK', results: [] });
        await tools.get('mapsGeocode').execute({ address: '123 Main St, West Lafayette' });
        const url = new URL(global.fetch.mock.calls[0][0]);
        expect(url.pathname).toBe('/maps/api/geocode/json');
        expect(url.searchParams.get('address')).toBe('123 Main St, West Lafayette');
        expect(url.searchParams.get('key')).toBe('test-key');
    });

    it.each([
        ['maps the response', { status: 'OK', results: [{ formatted_address: '610 Purdue Mall, West Lafayette, IN', place_id: 'place-123', geometry: { location: { lat: 40.4237, lng: -86.9212 } } }] },
            [40.4237, -86.9212], { formattedAddress: '610 Purdue Mall, West Lafayette, IN', placeId: 'place-123', location: { lat: 40.4237, lng: -86.9212 } }],
        ['returns null when nothing is found', { status: 'ZERO_RESULTS', results: [] }, [1, 2], null],
        ['falls back to the requested coordinates when a matched result has no geometry location',
            { status: 'OK', results: [{ formatted_address: 'Somewhere', place_id: 'place-456' }] },
            [1, 2], { formattedAddress: 'Somewhere', placeId: 'place-456', location: { lat: 1, lng: 2 } }],
    ])('reverse geocode shapes the query and %s', async (_label, body, [latitude, longitude], expected) => {
        serve(body);
        const result = await run('mapsReverseGeocode', { latitude, longitude });
        const url = new URL(global.fetch.mock.calls[0][0]);
        expect(url.pathname).toBe('/maps/api/geocode/json');
        expect(url.searchParams.get('latlng')).toBe(`${latitude},${longitude}`);
        expect(url.searchParams.get('key')).toBe('test-key');
        expect(result).toEqual(expected);
    });

    it('shapes directions and omits the polyline field', async () => {
        serve({ routes: [] });
        const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        await tools.get('mapsDirections').execute({ origin: 'Purdue University', destination: { latitude: 40.4, longitude: -86.9 }, travelMode: 'WALK', departureTime: future });
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
        expect(JSON.parse(options.body)).toEqual({ origin: { address: 'Purdue University' }, destination: { location: { latLng: { latitude: 40.4, longitude: -86.9 } } }, travelMode: 'WALK', departureTime: future });
        expect(options.headers['X-Goog-Api-Key']).toBe('test-key');
        expect(options.headers['X-Goog-FieldMask']).toContain('routes.legs.steps.navigationInstruction.instructions');
        expect(options.headers['X-Goog-FieldMask']).toContain('routes.legs.steps.transitDetails');
        expect(options.headers['X-Goog-FieldMask']).not.toContain('polyline');
    });

    it('rejects a past departureTime for non-TRANSIT modes before calling the API', async () => {
        process.env.GOOGLE_MAPS_API_KEY = 'test-key';
        global.fetch = jest.fn();
        await expect(
            tools.get('mapsDirections').execute({ origin: 'A', destination: 'B', travelMode: 'DRIVE', departureTime: '2020-01-01T00:00:00Z' })
        ).rejects.toThrow(/departureTime must be in the future/);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('allows a past departureTime for TRANSIT and surfaces transit step details', async () => {
        serve({
            routes: [{
                distanceMeters: 5000,
                duration: '1200s',
                legs: [{
                    steps: [{
                        distanceMeters: 5000,
                        staticDuration: '1200s',
                        transitDetails: {
                            headsign: 'Downtown',
                            stopCount: 4,
                            transitLine: { nameShort: '4B', vehicle: { type: 'BUS' } },
                            stopDetails: { departureStop: { name: 'Main St' }, arrivalStop: { name: 'Center Sq' } },
                        },
                    }],
                }],
            }],
        });
        const result = await run('mapsDirections', { origin: 'A', destination: 'B', travelMode: 'TRANSIT', departureTime: '2020-01-01T00:00:00Z' });
        expect(result.steps[0].transit).toMatchObject({ line: '4B', vehicle: 'BUS', headsign: 'Downtown', departureStop: 'Main St', arrivalStop: 'Center Sq', stopCount: 4 });
    });

    it.each([
        ['WALK', /beta/i],
        ['BICYCLE', /beta/i],
        ['DRIVE', undefined],
        ['TRANSIT', undefined],
    ])('%s routes carry the Routes API RouteTravelMode beta warning only when it applies', async (travelMode, warning) => {
        serve({ routes: [{ distanceMeters: 500, duration: '600s', legs: [{ steps: [] }] }] });
        const result = await run('mapsDirections', { origin: 'A', destination: 'B', travelMode });
        if (warning) expect(result.warning).toMatch(warning);
        else expect(result.warning).toBeUndefined();
    });

    it('uses a top-level field mask (no places. prefix) for place details', async () => {
        serve({ id: 'abc' });
        await tools.get('mapsPlaceDetails').execute({ placeId: 'abc' });
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toBe('https://places.googleapis.com/v1/places/abc');
        expect(options.headers['X-Goog-FieldMask']).toContain('id,displayName');
        expect(options.headers['X-Goog-FieldMask']).not.toContain('places.');
    });

    it('shapes the nearby search body with a circle restriction', async () => {
        serve({ places: [] });
        await tools.get('mapsSearchNearby').execute({ latitude: 40.4, longitude: -86.9, radiusMeters: 1500, includedTypes: ['gym'], maxResults: 5 });
        expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({
            locationRestriction: { circle: { center: { latitude: 40.4, longitude: -86.9 }, radius: 1500 } },
            maxResultCount: 5,
            includedTypes: ['gym'],
        });
    });

    // Regression: Google documents includedType on Text Search as a ranking bias,
    // not a filter, unless strictTypeFiltering is set: without it, a high-ranked
    // place of the wrong type (e.g. a gas station ranked above nearby restaurants)
    // would come back even though the tool promises type filtering. The whole body
    // is asserted so the request must actually ask the API to enforce the type.
    it('routes nearby keyword searches through a strict Text Search with a circular bias', async () => {
        serve({ places: [] });
        await tools.get('mapsSearchNearby').execute({ latitude: 40.4, longitude: -86.9, radiusMeters: 1500, includedTypes: ['cafe'], keyword: 'coffee', maxResults: 5 });
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toBe('https://places.googleapis.com/v1/places:searchText');
        expect(JSON.parse(options.body)).toEqual({
            textQuery: 'coffee',
            maxResultCount: 20,
            locationBias: { circle: { center: { latitude: 40.4, longitude: -86.9 }, radius: 1500 } },
            includedType: 'cafe',
            strictTypeFiltering: true,
        });
    });

    it('enforces the radius on keyword results and keeps relevant hits the old local filter would drop', async () => {
        serve({ places: [
            { id: 'inside', displayName: { text: 'Starbucks' }, types: ['cafe'], location: { latitude: 40.4, longitude: -86.9 } },
            { id: 'outside', displayName: { text: 'Coffee Barn' }, types: ['cafe'], location: { latitude: 41.4, longitude: -86.9 } },
        ] });
        const result = await run('mapsSearchNearby', { latitude: 40.4, longitude: -86.9, radiusMeters: 1000, keyword: 'coffee', maxResults: 5 });
        expect(result.map((place) => place.placeId)).toEqual(['inside']);
        expect(result[0].name).toBe('Starbucks');
    });

    it('runs one strict Text Search per requested type and merges the results when multiple types are given', async () => {
        process.env.GOOGLE_MAPS_API_KEY = 'test-key';
        global.fetch = jest.fn().mockImplementation((_url, options) => {
            const body = JSON.parse(options.body);
            const byType = {
                cafe: [{ id: 'cafe-match', displayName: { text: 'Starbucks' }, types: ['cafe'], location: { latitude: 40.4, longitude: -86.9 } }],
                bakery: [{ id: 'bakery-match', displayName: { text: 'Corner Bakery' }, types: ['bakery'], location: { latitude: 40.4, longitude: -86.9 } }],
            };
            return Promise.resolve(response({ places: byType[body.includedType] || [] }));
        });
        const result = await run('mapsSearchNearby', {
            latitude: 40.4, longitude: -86.9, radiusMeters: 1000, includedTypes: ['cafe', 'bakery'], keyword: 'coffee', maxResults: 5,
        });
        // One strict, per-type Text Search call for each requested type, not a single
        // unfiltered call with a local post-filter over a capped-at-20 page.
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(global.fetch.mock.calls.map(([, options]) => JSON.parse(options.body).strictTypeFiltering)).toEqual([true, true]);
        expect(result.map((place) => place.placeId).sort()).toEqual(['bakery-match', 'cafe-match']);
    });

    // -----------------------------------------------------------------------
    // API key redaction. Geocode/reverse-geocode embed GOOGLE_MAPS_API_KEY in
    // the request URL's query string, so no error path may echo it back.
    // -----------------------------------------------------------------------
    it('redacts a key query parameter in a permission denial', async () => {
        global.fetch = jest.fn().mockResolvedValue(response(
            { error: { status: 'PERMISSION_DENIED', message: 'Failed URL https://places.googleapis.com/v1/places?key=test-key' } },
            FORBIDDEN,
        ));
        const thrown = await rejectionOf(mapsFetch('https://places.googleapis.com/v1/places?key=test-key'));
        expect(thrown.message).toContain('Google Maps API error');
        expect(thrown.message).not.toContain('key=test-key');
    });

    it('regression: does not leak the API key when a network error message quotes the failed URL', async () => {
        // If the underlying fetch fails in a way whose error message echoes back
        // the URL it was given (e.g. an invalid-URL TypeError), the raw error
        // message would otherwise carry `?key=test-key` straight into a
        // caller-visible UserError. The transport-failure path no longer emits
        // any caught text at all — it returns the generic operation template —
        // so the key cannot appear redacted or otherwise.
        process.env.GOOGLE_MAPS_API_KEY = 'test-key';
        global.fetch = jest.fn().mockImplementation((url) => {
            throw new TypeError(`Failed to parse URL from ${url}`);
        });
        const thrown = await rejectionOf(tools.get('mapsGeocode').execute({ address: '123 Main St' }));
        expect(thrown.message).toBe('The Google Maps request operation failed.');
    });

    it('regression: does not leak the API key when the Google Maps API returns an error alongside the request status', async () => {
        // Same boundary, HTTP-error path: an error body/status line should never be able to
        // carry the key back to the caller even if a future response happens to include the
        // request URL in its error text.
        process.env.GOOGLE_MAPS_API_KEY = 'test-key';
        global.fetch = jest.fn().mockImplementation((url) => Promise.resolve(response(
            { status: 'REQUEST_DENIED', error_message: `API key invalid for request ${url}` },
            FORBIDDEN,
        )));
        const thrown = await rejectionOf(tools.get('mapsGeocode').execute({ address: '123 Main St' }));
        expect(thrown.message).toContain('Google Maps API error');
        expect(thrown.message).not.toContain('test-key');
    });
});
