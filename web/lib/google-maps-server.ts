import type { Position } from './territory-geometry.ts';

export type GeocodedAddress = {
  formattedAddress: string;
  center: Position;
};

export function getGoogleMapsBrowserKey(): string {
  return process.env.GOOGLE_MAPS_BROWSER_API_KEY?.trim() ?? '';
}

export function getGoogleMapsServerKey(): string {
  return process.env.GOOGLE_MAPS_SERVER_API_KEY?.trim() ?? '';
}

const LOOKUP_UNAVAILABLE = 'Address lookup is unavailable right now. Please try again later.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export async function geocodeAddress(
  address: string,
  fetcher: typeof fetch = fetch,
  apiKey = getGoogleMapsServerKey(),
): Promise<GeocodedAddress> {
  if (!apiKey) {
    throw new Error('Google server geocoding is not configured');
  }
  const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
  url.searchParams.set('address', address.trim());
  url.searchParams.set('key', apiKey);
  let payload: unknown;
  try {
    const response = await fetcher(url);
    payload = response.ok ? await response.json() : null;
  } catch {
    throw new Error(LOOKUP_UNAVAILABLE);
  }
  if (isRecord(payload) && payload.status === 'ZERO_RESULTS') {
    throw new Error('Could not resolve that church address');
  }
  // Every other status (quota, denied key, provider error) says nothing about the address.
  if (!isRecord(payload) || payload.status !== 'OK' || !Array.isArray(payload.results)) {
    throw new Error(LOOKUP_UNAVAILABLE);
  }
  const first = payload.results[0];
  if (
    !isRecord(first) ||
    typeof first.formatted_address !== 'string' ||
    !isRecord(first.geometry) ||
    !isRecord(first.geometry.location) ||
    typeof first.geometry.location.lat !== 'number' ||
    typeof first.geometry.location.lng !== 'number'
  ) {
    throw new Error(LOOKUP_UNAVAILABLE);
  }
  return {
    formattedAddress: first.formatted_address,
    center: [first.geometry.location.lng, first.geometry.location.lat],
  };
}
