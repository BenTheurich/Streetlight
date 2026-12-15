'use client';

import { type CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CoverageWorkspace } from '@/lib/coverage';
import {
  countEligibleHomesByCoverageClass,
  coverageRoadForSegment,
  coverageRoadPacketGroups,
  coverageRoadResultContent,
  coverageRoads,
  coverageSearchAnnouncement,
  currentWorkState,
  searchCoverageRoads,
  stackCoverageLabelRows,
} from '@/lib/coverage';

type CoverageDashboardProps = {
  active: boolean;
  workspace: CoverageWorkspace;
  selectedSegmentId: string | null;
  onSelectSegment: (id: string | null) => void;
  onOpenPackets: () => void;
  onOpenReconciliation: () => void;
  onOpenHistory: (packetId: string) => void;
};

const labelGapPixels = 6;

// Places each label in the first row where its rendered text clears every label already there.
function measuredLabelRows(labels: Element[]): number[] {
  const rows: DOMRect[][] = [];
  return labels.map((label) => {
    const box = label.getBoundingClientRect();
    const openRow = rows.findIndex((row) =>
      row.every(
        (other) =>
          box.left >= other.right + labelGapPixels || other.left >= box.right + labelGapPixels,
      ),
    );
    const rowIndex = openRow === -1 ? rows.length : openRow;
    if (!rows[rowIndex]) rows[rowIndex] = [];
    rows[rowIndex].push(box);
    return rowIndex;
  });
}

const coverageClasses = ['green', 'yellow', 'orange', 'red'] as const;

function formatDate(value: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(
    new Date(`${value}T00:00:00Z`),
  );
}

function outreachDateSummary(values: Array<string | null>): string {
  const dates = new Set(values);
  if (dates.size > 1) return 'Mixed dates';
  const [date] = dates;
  return date ? formatDate(date) : 'Never';
}

export function CoverageDashboard({
  active,
  workspace,
  selectedSegmentId,
  onSelectSegment,
  onOpenPackets,
  onOpenReconciliation,
  onOpenHistory,
}: CoverageDashboardProps) {
  const [query, setQuery] = useState('');
  const roads = useMemo(() => coverageRoads(workspace.segments), [workspace.segments]);
  const selected = coverageRoadForSegment(roads, selectedSegmentId);
  const search = useMemo(() => searchCoverageRoads(roads, query), [roads, query]);
  const selectedContent = selected ? coverageRoadResultContent(selected) : null;
  const searchAnnouncement = coverageSearchAnnouncement(query, search);
  const selectedDates = selected ? coverageRoadPacketGroups(selected.segments) : [];
  const workState = currentWorkState(workspace.activePackets);
  const distribution = useMemo(
    () => countEligibleHomesByCoverageClass(workspace.segments),
    [workspace.segments],
  );
  const distributionItems = coverageClasses.map((coverageClass) => ({
    coverageClass,
    homes: distribution[coverageClass],
  }));
  const totalHomes = distributionItems.reduce((total, item) => total + item.homes, 0);
  const visibleDistributionItems = distributionItems.filter((item) => item.homes > 0);
  let precedingHomes = 0;
  const positionedDistributionItems = visibleDistributionItems.map((item) => {
    const positionPercent = ((precedingHomes + item.homes / 2) / totalHomes) * 100;
    precedingHomes += item.homes;
    return { ...item, positionPercent };
  });
  // Used until the rendered labels can be measured.
  const estimatedLabelRows = stackCoverageLabelRows([
    ...positionedDistributionItems.map(({ positionPercent }) => ({
      positionPercent,
      gapPercent: 18,
    })),
    { positionPercent: 100, gapPercent: 40 },
  ]);
  const chartRef = useRef<HTMLDivElement>(null);
  const [measuredRows, setMeasuredRows] = useState<number[]>([]);
  const labelRows =
    measuredRows.length === estimatedLabelRows.length ? measuredRows : estimatedLabelRows;
  const distributionMarkers = positionedDistributionItems.map((item, index) => ({
    ...item,
    labelRow: labelRows[index],
  }));
  const totalLabelRow = labelRows.at(-1) ?? 0;
  const maxLabelRow = Math.max(...labelRows, 0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: New counts replace the labels to measure.
  useLayoutEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const labels = [
      ...chart.querySelectorAll(
        '.coverage-distribution-marker strong, .coverage-distribution-total',
      ),
    ];
    const measure = () => {
      if (!chart.offsetWidth) return;
      const rows = measuredLabelRows(labels);
      setMeasuredRows((current) => (current.join() === rows.join() ? current : rows));
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const element of [chart, ...labels]) observer.observe(element);
    return () => observer.disconnect();
  }, [distribution]);

  useEffect(() => {
    if (selected) setQuery(selected.streetName);
  }, [selected]);

  return (
    <aside className="territory-sidebar coverage-sidebar" hidden={!active}>
      <div className="sidebar-scroll">
        <section aria-labelledby="coverage-distribution-heading" className="coverage-distribution">
          <h2 id="coverage-distribution-heading">Estimated homes by last outreach</h2>
          <div
            className="coverage-distribution-chart"
            ref={chartRef}
            style={{ '--coverage-max-label-row': maxLabelRow } as CSSProperties}
          >
            <div
              aria-label={visibleDistributionItems
                .map(
                  (item) => `${item.coverageClass}: ${item.homes.toLocaleString()} estimated homes`,
                )
                .join('; ')}
              className="coverage-distribution-bar"
              role="img"
            >
              {distributionMarkers.map((item) => (
                <span
                  className={`coverage-distribution-segment ${item.coverageClass}`}
                  key={item.coverageClass}
                  style={{ flexGrow: item.homes }}
                >
                  <span
                    className={
                      item.homes / totalHomes < 0.08
                        ? 'coverage-distribution-marker edge'
                        : 'coverage-distribution-marker'
                    }
                    style={{ '--coverage-label-row': item.labelRow } as CSSProperties}
                  >
                    <strong>
                      <span
                        aria-hidden="true"
                        className={`coverage-road-swatch ${item.coverageClass}`}
                        style={{ display: 'inline-block', marginRight: '0.3em' }}
                      />
                      {item.homes.toLocaleString()}
                    </strong>
                  </span>
                </span>
              ))}
            </div>
            <p
              className="coverage-distribution-total"
              style={{ '--coverage-label-row': totalLabelRow } as CSSProperties}
            >
              <strong>{totalHomes.toLocaleString()}</strong> {totalHomes === 1 ? 'home' : 'homes'}{' '}
              total
            </p>
          </div>
        </section>
        <section className="coverage-segment-picker">
          <label className="coverage-field" htmlFor="coverage-street-search">
            Find a street
          </label>
          <input
            autoComplete="off"
            id="coverage-street-search"
            onChange={(event) => {
              setQuery(event.target.value);
              if (selectedSegmentId) onSelectSegment(null);
            }}
            placeholder="Search street names"
            type="search"
            value={query}
          />
          {!selected && !query.trim() && (
            <p className="coverage-search-status">
              Search by street name, or select a street directly on the map.
            </p>
          )}
          {!selected && searchAnnouncement && (
            <p className="coverage-search-status" role="status">
              {searchAnnouncement}
            </p>
          )}
          {!selected && search.total > 0 && (
            <ul className="coverage-search-results">
              {search.matches.map((road) => {
                const content = coverageRoadResultContent(road);
                const anchor = road.segments[0];
                return (
                  <li key={road.roadGroupId}>
                    <button
                      onClick={() => {
                        setQuery(content.streetName);
                        onSelectSegment(anchor.id);
                      }}
                      type="button"
                    >
                      <strong>{content.streetName}</strong>
                      <span>
                        {content.sections} {content.sections === 1 ? 'section' : 'sections'} ·{' '}
                        {content.estimatedTracts} estimated tract
                        {content.estimatedTracts === 1 ? '' : 's'} · Last outreach:{' '}
                        {content.lastOutreach === 'mixed'
                          ? 'Mixed dates'
                          : content.lastOutreach
                            ? formatDate(content.lastOutreach)
                            : 'Never'}
                      </span>
                      <small>{content.eligibility}</small>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
        {selected && (
          <section className="coverage-detail">
            <h2>{selected.streetName}</h2>
            <dl className="coverage-detail-facts">
              <div>
                <dt>Estimated tracts</dt>
                <dd>{selectedContent?.estimatedTracts}</dd>
              </div>
              <div>
                <dt>Road sections</dt>
                <dd>{selected.segments.length}</dd>
              </div>
              <div>
                <dt>Last outreach</dt>
                <dd>
                  {outreachDateSummary(selected.segments.map(({ lastCoveredOn }) => lastCoveredOn))}
                </dd>
              </div>
              <div>
                <dt>Availability</dt>
                <dd>{selectedContent?.eligibility}</dd>
              </div>
            </dl>
            <section aria-labelledby="road-coverage-heading" className="coverage-road-breakdown">
              <h3 id="road-coverage-heading">Coverage along this road</h3>
              <ul>
                {selectedDates.map((group) => {
                  const row = (
                    <>
                      <span
                        aria-hidden="true"
                        className={`coverage-road-swatch ${group.coverageClass}`}
                      />
                      <span>
                        <strong>
                          {group.lastCoveredOn ? formatDate(group.lastCoveredOn) : 'Never reached'}
                        </strong>
                        <small>
                          {group.sections} {group.sections === 1 ? 'section' : 'sections'}
                        </small>
                      </span>
                      <span>
                        {group.estimatedTracts} {group.estimatedTracts === 1 ? 'tract' : 'tracts'}
                      </span>
                    </>
                  );
                  return (
                    <li key={group.packetId ?? group.lastCoveredOn ?? 'never'}>
                      {group.packetId && group.lastCoveredOn ? (
                        <button
                          aria-label={`Open packet history from ${formatDate(group.lastCoveredOn)}`}
                          className="coverage-road-row"
                          onClick={() => onOpenHistory(group.packetId as string)}
                          type="button"
                        >
                          {row}
                        </button>
                      ) : (
                        <div className="coverage-road-row">{row}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          </section>
        )}
      </div>
      <section aria-labelledby="current-work-heading" className="current-work">
        <h2 id="current-work-heading">Current work</h2>
        {workState === 'active' ? (
          <div className="current-work-copy">
            <strong>
              <span className="current-work-count">{workspace.activePackets}</span>
              active packet
              {workspace.activePackets === 1 ? '' : 's'} awaiting reconciliation
            </strong>
            <p>Check which printed sheets are still on the table.</p>
            <button onClick={onOpenReconciliation} type="button">
              Reconcile packets
            </button>
          </div>
        ) : (
          <div className="current-work-copy">
            <strong>Coverage is ready for another batch.</strong>
            <p>Generate connected packets from the streets that have waited longest.</p>
            <button onClick={onOpenPackets} type="button">
              Generate packets
            </button>
          </div>
        )}
      </section>
    </aside>
  );
}
