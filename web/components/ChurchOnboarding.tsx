'use client';

import Image from 'next/image';
import { useEffect, useRef, useState } from 'react';
import { loadGoogleMaps } from '@/lib/google-maps-browser';
import { StreetlightSelect } from './StreetlightSelect';

export function ChurchOnboarding({
  churchName,
  initialTimeZone,
  mapsApiKey,
  timeZones,
}: {
  churchName: string;
  initialTimeZone: string;
  mapsApiKey: string;
  timeZones: string[];
}) {
  const placeSearchRef = useRef<HTMLDivElement>(null);
  const manualAddressRef = useRef<HTMLInputElement>(null);
  const focusManualAddressRef = useRef(false);
  const [address, setAddress] = useState('');
  const [placeSearchFailed, setPlaceSearchFailed] = useState(!mapsApiKey);
  const [timeZone, setTimeZone] = useState(initialTimeZone);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Every address problem, including the server's, names the address. Show it beside that field.
  const addressError = /\baddress\b/i.test(error) ? error : '';
  const addressErrorMessage = addressError && (
    <p className="field-error" id="church-address-error" role="alert">
      {addressError}
    </p>
  );

  useEffect(() => {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (timeZones.includes(detected)) setTimeZone(detected);
  }, [timeZones]);

  useEffect(() => {
    const container = placeSearchRef.current;
    if (!mapsApiKey || placeSearchFailed || !container) return;
    let disposed = false;
    let selectionVersion = 0;

    function fallBackToManualAddress() {
      if (disposed) return;
      selectionVersion += 1;
      setAddress('');
      setPlaceSearchFailed(true);
      setError('Address search is unavailable. Enter the full church address instead.');
    }

    void loadGoogleMaps(mapsApiKey)
      .then(async (maps) => {
        const { PlaceAutocompleteElement } = (await maps.importLibrary(
          'places',
        )) as google.maps.PlacesLibrary;
        if (disposed) return;
        const autocomplete = new PlaceAutocompleteElement();
        autocomplete.className = 'church-place-autocomplete';
        autocomplete.description = 'Search for your church or address';
        autocomplete.placeholder = 'Search for your church or address';
        autocomplete.addEventListener('input', () => {
          selectionVersion += 1;
          setAddress('');
          setError('');
        });
        autocomplete.addEventListener('gmp-error', fallBackToManualAddress);
        autocomplete.addEventListener('gmp-select', async (event) => {
          const version = ++selectionVersion;
          setAddress('');
          setError('');
          try {
            const place = (
              event as google.maps.places.PlacePredictionSelectEvent
            ).placePrediction.toPlace();
            await place.fetchFields({ fields: ['formattedAddress'] });
            if (disposed || version !== selectionVersion) return;
            if (!place.formattedAddress) throw new Error('No formatted address');
            setAddress(place.formattedAddress);
          } catch {
            if (!disposed && version === selectionVersion) fallBackToManualAddress();
          }
        });
        container.replaceChildren(autocomplete);
      })
      .catch(fallBackToManualAddress);

    return () => {
      disposed = true;
      container.replaceChildren();
    };
  }, [mapsApiKey, placeSearchFailed]);

  return (
    <main className="church-onboarding">
      <header className="onboarding-header">
        <div className="onboarding-brand">
          <Image alt="" height="40" src="/landing/streetlight-logo-white-v2.webp" width="24" />
          <span>Streetlight</span>
        </div>
        <a href="/logout">Sign out</a>
      </header>
      <section>
        <p>WELCOME TO STREETLIGHT</p>
        <h1>Begin with your church.</h1>
        <p>Tell us where your church meets so Streetlight can prepare your outreach area.</p>
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (!address.trim()) {
              setError(
                placeSearchFailed
                  ? 'Enter the full church address.'
                  : 'Choose your church or address from the suggestions.',
              );
              (placeSearchFailed
                ? manualAddressRef.current
                : (placeSearchRef.current?.firstElementChild as HTMLElement | null)
              )?.focus();
              return;
            }
            setBusy(true);
            setError('');
            try {
              const response = await fetch('/api/onboarding', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))),
              });
              if (response.ok) {
                window.location.reload();
                return;
              }
              const result = (await response.json().catch(() => null)) as { error?: string } | null;
              setError(result?.error || 'Streetlight could not begin setup. Try again.');
            } catch {
              setError('Could not reach Streetlight. Check your connection and try again.');
            }
            setBusy(false);
          }}
        >
          <label>
            Church name
            <input
              name="churchName"
              defaultValue={churchName}
              required
              autoComplete="organization"
            />
          </label>
          <div className="church-onboarding-field">
            <label htmlFor={placeSearchFailed ? 'church-address' : undefined}>
              Church or address
            </label>
            {placeSearchFailed ? (
              <>
                <input
                  aria-describedby={
                    addressError
                      ? 'church-address-help church-address-error'
                      : 'church-address-help'
                  }
                  aria-invalid={addressError ? true : undefined}
                  id="church-address"
                  value={address}
                  onChange={(event) => {
                    setAddress(event.target.value);
                    setError('');
                  }}
                  autoComplete="street-address"
                  placeholder="Search for your church or address"
                  ref={(input) => {
                    manualAddressRef.current = input;
                    if (!input || !focusManualAddressRef.current) return;
                    focusManualAddressRef.current = false;
                    input.focus();
                  }}
                />
                <small id="church-address-help" style={{ fontSize: '0.85rem' }}>
                  Include the street, city, and state.
                </small>
                {addressErrorMessage}
              </>
            ) : (
              <>
                <div ref={placeSearchRef} />
                {addressErrorMessage}
                <button
                  onClick={() => {
                    focusManualAddressRef.current = true;
                    setAddress('');
                    setError('');
                    setPlaceSearchFailed(true);
                  }}
                  style={{
                    border: '1px solid rgb(247 242 232 / 64%)',
                    background: 'transparent',
                    color: 'inherit',
                  }}
                  type="button"
                >
                  Enter address manually
                </button>
              </>
            )}
            <input name="address" value={address} type="hidden" readOnly />
          </div>
          <label htmlFor="church-time-zone">
            Time zone
            <StreetlightSelect
              ariaLabel="Time zone"
              id="church-time-zone"
              name="timeZone"
              onValueChange={setTimeZone}
              options={timeZones.map((zone) => ({
                label: zone.replaceAll('_', ' '),
                value: zone,
              }))}
              required
              value={timeZone}
            />
          </label>
          {error && !addressError && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" disabled={busy}>
            {busy ? 'Finding your church…' : 'Continue to Region Setup'}
          </button>
        </form>
      </section>
    </main>
  );
}
