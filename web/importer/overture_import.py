import argparse
import json
import math
import re
import sys
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, redirect_stdout
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone


ALWAYS_KEEP = {"residential", "living_street"}
KEEP_WITH_ADDRESS = {"primary", "secondary", "tertiary", "unclassified"}
MAX_ADDRESS_DISTANCE_METERS = 40
SPATIAL_MATCH_MARGIN_METERS = 8
NAME_MATCH_DISTANCE_METERS = 100
NAME_MATCH_MARGIN_METERS = 2
GROUP_MATCH_MIN_SPAN_METERS = 20
GROUP_MATCH_MAX_ANGLE_DEGREES = 30
ADDRESS_CLUSTER_GAP_METERS = 150
BUILDING_ADDRESS_DISTANCE_METERS = 15
MAP_BUILDING_MATCH_METERS = 10
FEMA_DUPLICATE_METERS = 5
ROW_GAP_MAX_NEIGHBOR_METERS = 35
ROW_GAP_MAX_SETBACK_DIFFERENCE_METERS = 12
ROW_GAP_MIN_AREA_RATIO = 0.55
ROW_GAP_MAX_AREA_RATIO = 2.5
ROW_GAP_MIN_COMPACTNESS = 0.45
ROW_GAP_LOCAL_RADIUS_METERS = 100
ROW_GAP_MAX_ALONG_METERS = 90
ROW_GAP_MIN_LOCAL_AREA_SQUARE_METERS = 40
ROW_GAP_MAX_LOCAL_AREA_SQUARE_METERS = 800
FEMA_STRUCTURES_URL = (
    "https://services2.arcgis.com/FiaPA4ga0iQKduv3/arcgis/rest/services/"
    "USA_Structures_View/FeatureServer/0/query"
)
FEMA_PAGE_SIZE = 2000
MAX_SEGMENT_HOMES = 100
OVERTURE_STAC_URL = "https://stac.overturemaps.org"
OVERTURE_DATA_URL = "s3://overturemaps-us-west-2/release"
# Keep in step with OLDEST_IMPORT_RELEASE_DATE in web/lib/overture-import.ts.
OLDEST_IMPORT_RELEASE_DATE = date(2026, 10, 21)
OVERTURE_RETENTION_DAYS = 60
OVERTURE_RELEASE_WARNING_DAYS = 45
MAX_RELEASE_CANDIDATES = 3
SOURCE_SELECTION_SECONDS = 180
SOURCE_REQUEST_SECONDS = 15
MAX_SOURCE_METADATA_BYTES = 2 * 1024 * 1024
TURN_SPLIT_DEGREES = 85
EARTH_RADIUS_MILES = 3958.7613
EARTH_RADIUS_METERS = EARTH_RADIUS_MILES * 1609.344
APARTMENT_SQUARE_METERS_PER_TRACT = 100
SUFFIXES = {
    "avenue": "ave",
    "drive": "dr",
    "lane": "ln",
    "place": "pl",
    "road": "rd",
    "street": "st",
    "circle": "cir",
    "court": "ct",
    "parkway": "pkwy",
}
DISPLAY_SUFFIXES = {value: key.title() for key, value in SUFFIXES.items()}
STAGE_PREFIX = "STREETLIGHT_STAGE:"
SOURCE_PREFIX = "STREETLIGHT_SOURCE:"
ERROR_PREFIX = "STREETLIGHT_ERROR:"
RELEASE_PATTERN = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2})\.(0|[1-9][0-9]{0,3})"
)
SCHEMA_VERSION_PATTERN = re.compile(
    r"v?(2\.(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3}))"
)

SEGMENT_DATASET = "theme=transportation/type=segment/*"
ADDRESS_DATASET = "theme=addresses/type=address/*"
BUILDING_DATASET = "theme=buildings/type=building/*"
LAND_USE_DATASET = "theme=base/type=land_use/*"
# The release file index names each data file by its public HTTPS URL.
OVERTURE_INDEX_HREF_URL = (
    "https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/release"
)
INDEX_COLLECTIONS = {
    SEGMENT_DATASET: "segment",
    ADDRESS_DATASET: "address",
    BUILDING_DATASET: "building",
    LAND_USE_DATASET: "land_use",
}
_TEXT = {"VARCHAR"}
_NUMBER = {"DOUBLE", "FLOAT", "BIGINT", "INTEGER", "SMALLINT"}
_COMMON_TYPES = {
    "id": _TEXT,
    "geometry": {"GEOMETRY", "GEOMETRY('OGC:CRS84')"},
    "bbox.xmin": _NUMBER,
    "bbox.xmax": _NUMBER,
    "bbox.ymin": _NUMBER,
    "bbox.ymax": _NUMBER,
}
# Every source field the importer reads or filters on, with the types it can handle.
CONSUMED_TYPES = {
    SEGMENT_DATASET: {
        **_COMMON_TYPES,
        "names.primary": _TEXT,
        "subtype": _TEXT,
        "class": _TEXT,
        "connectors[1].connector_id": _TEXT,
        "connectors[1].at": _NUMBER,
    },
    ADDRESS_DATASET: {
        **_COMMON_TYPES,
        "number": _TEXT,
        "street": _TEXT,
        "postal_city": _TEXT,
        "postcode": _TEXT,
        "unit": _TEXT,
        "address_levels[1].value": _TEXT,
    },
    BUILDING_DATASET: {
        **_COMMON_TYPES,
        "subtype": _TEXT,
        "class": _TEXT,
        "height": _NUMBER,
        "num_floors": _NUMBER,
    },
    LAND_USE_DATASET: {
        **_COMMON_TYPES,
        "names.primary": _TEXT,
        "class": _TEXT,
        "source_tags['residential']": _TEXT,
    },
}


@dataclass(frozen=True)
class OvertureSource:
    release: str
    schema_version: str


class SourceError(Exception):
    """A source failure whose message contains no raw provider text."""

    def __init__(self, kind, message):
        super().__init__(message)
        self.kind = kind


@dataclass(frozen=True)
class NormalizedImportResult:
    _segments: list
    _apartment_sites: list
    _quality: dict

    @classmethod
    def from_sources(cls, roads, addresses, buildings=None, apartment_areas=None):
        return _normalize_sources(roads, addresses, buildings, apartment_areas)

    def process_payload(
        self,
        *,
        source,
        center,
        radius_miles,
        completed_at,
        building_mode,
        map_buildings,
    ):
        return {
            "release": source.release,
            "schemaVersion": source.schema_version,
            "center": list(center),
            "radiusMiles": radius_miles,
            "completedAt": completed_at.isoformat(),
            "normalizerVersion": 12,
            "buildingMode": building_mode,
            "mapBuildings": map_buildings,
            "segments": self._segments,
            "apartmentSites": self._apartment_sites,
            "quality": self._quality,
        }

    def benchmark_projection(self, reference_addresses):
        return {
            "importQuality": self._quality,
            "benchmark": _benchmark_metrics(self, reference_addresses),
        }


def _report_stage(stage):
    print(f"{STAGE_PREFIX}{stage}", file=sys.stderr, flush=True)


class SpatialIndex:
    def __init__(self, features, bbox_getter, cell_meters=50):
        self._features = list(features)
        self._bbox_getter = bbox_getter
        self._cell_meters = cell_meters
        bounds = [bbox_getter(feature) for feature in self._features]
        self._latitude = (
            sum((bbox[1] + bbox[3]) / 2 for bbox in bounds) / len(bounds)
            if bounds
            else 0
        )
        self._longitude_scale = 111_320 * max(
            math.cos(math.radians(self._latitude)), 0.01
        )
        self._cells = {}
        for index, bbox in enumerate(bounds):
            west, south = self._cell(bbox[0], bbox[1])
            east, north = self._cell(bbox[2], bbox[3])
            for x in range(west, east + 1):
                for y in range(south, north + 1):
                    self._cells.setdefault((x, y), []).append(index)

    def _cell(self, longitude, latitude):
        return (
            math.floor(longitude * self._longitude_scale / self._cell_meters),
            math.floor(latitude * 111_320 / self._cell_meters),
        )

    def nearby(self, point, radius_meters):
        longitude_delta = radius_meters / self._longitude_scale
        latitude_delta = radius_meters / 111_320
        return self.intersecting(
            [
                point[0] - longitude_delta,
                point[1] - latitude_delta,
                point[0] + longitude_delta,
                point[1] + latitude_delta,
            ]
        )

    def intersecting(self, bbox, padding_meters=0):
        longitude_padding = padding_meters / self._longitude_scale
        latitude_padding = padding_meters / 111_320
        west = bbox[0] - longitude_padding
        south = bbox[1] - latitude_padding
        east = bbox[2] + longitude_padding
        north = bbox[3] + latitude_padding
        west_cell, south_cell = self._cell(west, south)
        east_cell, north_cell = self._cell(east, north)
        indexes = set()
        for x in range(west_cell, east_cell + 1):
            for y in range(south_cell, north_cell + 1):
                indexes.update(self._cells.get((x, y), ()))
        candidates = [
            self._features[index]
            for index in indexes
            if (
                (bounds := self._bbox_getter(self._features[index]))[0] <= east
                and bounds[2] >= west
                and bounds[1] <= north
                and bounds[3] >= south
            )
        ]
        return sorted(
            candidates,
            key=lambda feature: str(
                feature.get("id") or feature.get("segment_id") or ""
            ),
        )


DIRECTION_NAMES = {
    "n": "north",
    "north": "north",
    "s": "south",
    "south": "south",
    "e": "east",
    "east": "east",
    "w": "west",
    "west": "west",
}
RESIDENTIAL_BUILDING_CLASSES = {
    "bungalow",
    "detached",
    "dwelling_house",
    "house",
    "semi",
    "semidetached_house",
}
APARTMENT_BUILDING_CLASSES = {"apartments"}


def canonical_street_name(value: str) -> str:
    words = re.sub(r"[^a-z0-9 ]", " ", value.lower()).split()
    return " ".join(SUFFIXES.get(word, word) for word in words)


def _street_name_core(value):
    ignored = set(DIRECTION_NAMES) | set(DISPLAY_SUFFIXES)
    return "".join(
        word for word in canonical_street_name(value).split() if word not in ignored
    )


def _street_directions(value):
    return {
        DIRECTION_NAMES[word]
        for word in canonical_street_name(value).split()
        if word in DIRECTION_NAMES
    }


def _directions_compatible(first, second):
    first_directions = _street_directions(first)
    second_directions = _street_directions(second)
    return (
        not first_directions
        or not second_directions
        or bool(first_directions & second_directions)
    )


def _street_names_equivalent(first, second):
    return (
        _street_name_core(first) == _street_name_core(second)
        and _directions_compatible(first, second)
    )


def _inferred_display_name(value):
    return " ".join(
        DISPLAY_SUFFIXES.get(word, word.title())
        for word in canonical_street_name(value).split()
    )


def _supported_address_name(addresses, minimum):
    name_counts = {}
    for address_item in addresses:
        name = canonical_street_name(address_item["street"])
        if name:
            name_counts[name] = name_counts.get(name, 0) + 1
    ranked_names = sorted(name_counts.items(), key=lambda item: (-item[1], item[0]))
    if not ranked_names:
        return None
    inferred_name, inferred_count = ranked_names[0]
    runner_up_count = ranked_names[1][1] if len(ranked_names) > 1 else 0
    if (
        inferred_count < minimum
        or inferred_count / len(addresses) < 0.8
        or inferred_count <= runner_up_count
    ):
        return None
    raw_counts = {}
    for address_item in addresses:
        if canonical_street_name(address_item["street"]) == inferred_name:
            raw_counts[address_item["street"]] = raw_counts.get(address_item["street"], 0) + 1
    raw_name = min(raw_counts, key=lambda value: (-raw_counts[value], value.casefold(), value))
    return _inferred_display_name(raw_name)


def keep_segment(road_class: str, address_count: int) -> bool:
    return road_class in ALWAYS_KEEP or (
        road_class in KEEP_WITH_ADDRESS and address_count > 0
    )


def _display_name(road):
    primary = (road["properties"].get("names") or {}).get("primary")
    if isinstance(primary, str) and canonical_street_name(primary):
        return primary
    return None


def _lines(geometry):
    if geometry["type"] == "LineString":
        return [geometry["coordinates"]]
    return geometry["coordinates"]


def _line_geometry_bbox(geometry):
    points = [point for line in _lines(geometry) for point in line]
    return [
        min(point[0] for point in points),
        min(point[1] for point in points),
        max(point[0] for point in points),
        max(point[1] for point in points),
    ]


def _segment_bbox(segment):
    coordinates = segment["coordinates"]
    return [
        min(point[0] for point in coordinates),
        min(point[1] for point in coordinates),
        max(point[0] for point in coordinates),
        max(point[1] for point in coordinates),
    ]


def _split_turns(coordinates):
    parts = []
    start = 0
    for index in range(1, len(coordinates) - 1):
        previous, current, following = coordinates[index - 1 : index + 2]
        longitude_scale = math.cos(math.radians(current[1]))
        incoming = (
            (current[0] - previous[0]) * longitude_scale,
            current[1] - previous[1],
        )
        outgoing = (
            (following[0] - current[0]) * longitude_scale,
            following[1] - current[1],
        )
        lengths = math.hypot(*incoming) * math.hypot(*outgoing)
        if not lengths:
            continue
        cosine = max(
            -1,
            min(1, (incoming[0] * outgoing[0] + incoming[1] * outgoing[1]) / lengths),
        )
        if math.degrees(math.acos(cosine)) >= TURN_SPLIT_DEGREES:
            parts.append(coordinates[start : index + 1])
            start = index
    parts.append(coordinates[start:])
    return parts


def _segment_length(start, end):
    longitude_scale = math.cos(math.radians((start[1] + end[1]) / 2))
    return math.hypot(
        (end[0] - start[0]) * longitude_scale,
        end[1] - start[1],
    )


def _connector_parts(lines, connectors):
    segment_lengths = [
        [_segment_length(start, end) for start, end in zip(line, line[1:])]
        for line in lines
    ]
    total_length = sum(sum(lengths) for lengths in segment_lengths)
    targets = sorted(
        {
            connector["at"] * total_length
            for connector in connectors
            if connector.get("connector_id")
            and isinstance(connector.get("at"), (int, float))
            and 0 < connector["at"] < 1
        }
    )
    insertions = [{} for _ in lines]
    cuts = [set() for _ in lines]
    traversed = 0
    for line_index, (line, lengths) in enumerate(zip(lines, segment_lengths)):
        for segment_index, (start, end, length) in enumerate(
            zip(line, line[1:], lengths)
        ):
            for target in targets:
                if length and traversed <= target <= traversed + length:
                    amount = (target - traversed) / length
                    point = [
                        start[0] + amount * (end[0] - start[0]),
                        start[1] + amount * (end[1] - start[1]),
                    ]
                    cuts[line_index].add(tuple(point))
                    if 0 < amount < 1:
                        insertions[line_index].setdefault(segment_index, []).append(
                            (amount, point)
                        )
            traversed += length

    result = []
    for line_index, coordinates in enumerate(lines):
        expanded = [coordinates[0]]
        for segment_index, end in enumerate(coordinates[1:]):
            expanded.extend(
                point
                for _, point in sorted(
                    insertions[line_index].get(segment_index, []),
                    key=lambda item: item[0],
                )
                if point != expanded[-1]
            )
            if end != expanded[-1]:
                expanded.append(end)
        start = 0
        parts = []
        for index in range(1, len(expanded) - 1):
            if tuple(expanded[index]) in cuts[line_index]:
                parts.append(expanded[start : index + 1])
                start = index
        parts.append(expanded[start:])
        result.append(parts)
    return result


def _distance_to_line(point, coordinates):
    scale_x = 111_320 * math.cos(math.radians(point[1]))
    scale_y = 111_320
    px, py = point[0] * scale_x, point[1] * scale_y
    best = math.inf
    for start, end in zip(coordinates, coordinates[1:]):
        ax, ay = start[0] * scale_x, start[1] * scale_y
        bx, by = end[0] * scale_x, end[1] * scale_y
        dx, dy = bx - ax, by - ay
        length_squared = dx * dx + dy * dy
        amount = (
            max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / length_squared))
            if length_squared
            else 0
        )
        best = min(best, math.hypot(px - (ax + amount * dx), py - (ay + amount * dy)))
    return best


def _distance_along_line(point, coordinates):
    scale_x = math.cos(math.radians(point[1]))
    px, py = point[0] * scale_x, point[1]
    traversed = 0
    best = (math.inf, 0)
    for start, end in zip(coordinates, coordinates[1:]):
        ax, ay = start[0] * scale_x, start[1]
        bx, by = end[0] * scale_x, end[1]
        dx, dy = bx - ax, by - ay
        length_squared = dx * dx + dy * dy
        amount = (
            max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / length_squared))
            if length_squared
            else 0
        )
        distance = math.hypot(px - (ax + amount * dx), py - (ay + amount * dy))
        if distance < best[0]:
            best = (distance, traversed + amount * _segment_length(start, end))
        traversed += _segment_length(start, end)
    return best[1]


def _principal_axis_angle(points):
    mean_latitude = sum(point[1] for point in points) / len(points)
    longitude_scale = math.cos(math.radians(mean_latitude))
    projected = [(point[0] * longitude_scale, point[1]) for point in points]
    center_x = sum(point[0] for point in projected) / len(projected)
    center_y = sum(point[1] for point in projected) / len(projected)
    xx = sum((point[0] - center_x) ** 2 for point in projected)
    yy = sum((point[1] - center_y) ** 2 for point in projected)
    xy = sum(
        (point[0] - center_x) * (point[1] - center_y)
        for point in projected
    )
    return math.atan2(2 * xy, xx - yy) / 2


def _address_group_aligns_with_segment(address_group, segment):
    address_points = [address_item["point"] for address_item in address_group]
    longitude_scale = math.cos(
        math.radians(sum(point[1] for point in address_points) / len(address_points))
    )
    address_span = math.hypot(
        (max(point[0] for point in address_points) - min(point[0] for point in address_points))
        * longitude_scale,
        max(point[1] for point in address_points) - min(point[1] for point in address_points),
    ) * 111_320
    segment_span = sum(
        _segment_length(start, end)
        for start, end in zip(segment["coordinates"], segment["coordinates"][1:])
    ) * 111_320
    if (
        address_span < GROUP_MATCH_MIN_SPAN_METERS
        or segment_span < GROUP_MATCH_MIN_SPAN_METERS
    ):
        return False
    difference = abs(
        (
            _principal_axis_angle(address_points)
            - _principal_axis_angle(segment["coordinates"])
            + math.pi / 2
        )
        % math.pi
        - math.pi / 2
    )
    return math.degrees(difference) <= GROUP_MATCH_MAX_ANGLE_DEGREES


def _address_clusters(addresses):
    remaining = set(range(len(addresses)))
    clusters = []
    while remaining:
        queue = [remaining.pop()]
        cluster = []
        while queue:
            index = queue.pop()
            cluster.append(addresses[index])
            point = addresses[index]["point"]
            connected = []
            for candidate_index in remaining:
                candidate = addresses[candidate_index]["point"]
                longitude_scale = math.cos(math.radians((point[1] + candidate[1]) / 2))
                distance = math.hypot(
                    (point[0] - candidate[0]) * longitude_scale,
                    point[1] - candidate[1],
                ) * 111_320
                if distance <= ADDRESS_CLUSTER_GAP_METERS:
                    connected.append(candidate_index)
            for candidate_index in connected:
                remaining.remove(candidate_index)
                queue.append(candidate_index)
        clusters.append(cluster)
    return clusters


def _nearest_unambiguous_segment(
    point,
    segments,
    max_distance=MAX_ADDRESS_DISTANCE_METERS,
    margin=SPATIAL_MATCH_MARGIN_METERS,
):
    ranked = sorted(
        (
            _distance_to_line(point, segment["coordinates"]),
            segment["source_id"],
            segment["part_index"],
            segment,
        )
        for segment in segments
    )
    if not ranked or ranked[0][0] > max_distance:
        return None
    if (
        len(ranked) > 1
        and ranked[1][0] <= max_distance
        and ranked[1][0] - ranked[0][0] < margin
    ):
        return None
    return ranked[0][3]


def _building_point(geometry):
    polygons = (
        [geometry["coordinates"]]
        if geometry["type"] == "Polygon"
        else geometry["coordinates"]
    )
    points = [
        point
        for polygon in polygons
        for point in polygon[0][:-1] or polygon[0]
    ]
    return [
        sum(point[0] for point in points) / len(points),
        sum(point[1] for point in points) / len(points),
    ]


def _ring_area_square_meters(ring):
    if len(ring) < 3:
        return 0
    latitude = math.radians(sum(point[1] for point in ring) / len(ring))
    points = [
        (
            math.radians(point[0]) * EARTH_RADIUS_METERS * math.cos(latitude),
            math.radians(point[1]) * EARTH_RADIUS_METERS,
        )
        for point in ring
    ]
    return abs(
        sum(
            start[0] * end[1] - end[0] * start[1]
            for start, end in zip(points, points[1:] + points[:1])
        )
        / 2
    )


def _apartment_footprint_estimate(building):
    geometry = building["geometry"]
    polygons = (
        [geometry["coordinates"]]
        if geometry["type"] == "Polygon"
        else geometry["coordinates"]
    )
    footprint = sum(
        max(
            0,
            _ring_area_square_meters(polygon[0])
            - sum(_ring_area_square_meters(hole) for hole in polygon[1:]),
        )
        for polygon in polygons
    )
    properties = building["properties"]
    floors = properties.get("num_floors")
    if not isinstance(floors, int) or floors < 1:
        height = properties.get("height")
        floors = (
            max(1, round(height / 3))
            if isinstance(height, (int, float)) and height > 0
            else 1
        )
    return max(
        2,
        round(footprint * floors / APARTMENT_SQUARE_METERS_PER_TRACT),
    )


def _point_in_ring(point, ring):
    inside = False
    previous = ring[-1]
    for current in ring:
        if (current[1] > point[1]) != (previous[1] > point[1]):
            longitude = (previous[0] - current[0]) * (
                point[1] - current[1]
            ) / (previous[1] - current[1]) + current[0]
            if point[0] < longitude:
                inside = not inside
        previous = current
    return inside


def _building_has_address(building, point, addresses, address_index=None):
    polygons = (
        [building["geometry"]["coordinates"]]
        if building["geometry"]["type"] == "Polygon"
        else building["geometry"]["coordinates"]
    )
    candidates = (
        address_index.nearby(point, BUILDING_ADDRESS_DISTANCE_METERS)
        if address_index is not None
        else addresses
    )
    for address_item in candidates:
        if any(
            _point_in_ring(address_item["point"], polygon[0])
            for polygon in polygons
        ):
            return True
        if _distance_to_line(
            address_item["point"],
            [point, point],
        ) <= BUILDING_ADDRESS_DISTANCE_METERS:
            return True
    return False


def _geometry_polygons(geometry):
    return (
        [geometry["coordinates"]]
        if geometry["type"] == "Polygon"
        else geometry["coordinates"]
    )


def _geometry_bbox(geometry):
    points = [
        point
        for polygon in _geometry_polygons(geometry)
        for ring in polygon
        for point in ring
    ]
    return (
        min(point[0] for point in points),
        min(point[1] for point in points),
        max(point[0] for point in points),
        max(point[1] for point in points),
    )


def _geometry_distance(point, geometry):
    distances = []
    for polygon in _geometry_polygons(geometry):
        if not polygon or not polygon[0]:
            continue
        if _point_in_ring(point, polygon[0]) and not any(
            _point_in_ring(point, hole) for hole in polygon[1:]
        ):
            return 0
        distances.extend(_distance_to_line(point, ring) for ring in polygon if len(ring) > 1)
    return min(distances, default=math.inf)


def _geometry_area_square_meters(geometry):
    return sum(
        max(
            0,
            _ring_area_square_meters(polygon[0])
            - sum(_ring_area_square_meters(hole) for hole in polygon[1:]),
        )
        for polygon in _geometry_polygons(geometry)
        if polygon and polygon[0]
    )


def _ring_perimeter_meters(ring):
    return sum(
        math.hypot(*_local_vector(end, start))
        for start, end in zip(ring, ring[1:])
    )


def _geometry_compactness(geometry):
    area = _geometry_area_square_meters(geometry)
    perimeter = sum(
        _ring_perimeter_meters(ring)
        for polygon in _geometry_polygons(geometry)
        for ring in polygon
    )
    return 4 * math.pi * area / (perimeter * perimeter) if perimeter else 0


def _mutual_centroid_to_footprint_distance(first, second):
    return min(
        _geometry_distance(_building_point(first), second),
        _geometry_distance(_building_point(second), first),
    )


def _local_vector(point, origin):
    return (
        (point[0] - origin[0]) * 111_320 * math.cos(math.radians(origin[1])),
        (point[1] - origin[1]) * 111_320,
    )


def _nearest_named_road_tangent(point, street, roads):
    best = None
    for road in roads:
        name = _display_name(road)
        if not name or not _street_names_equivalent(name, street):
            continue
        for line_index, coordinates in enumerate(_lines(road["geometry"])):
            for segment_index, (start, end) in enumerate(
                zip(coordinates, coordinates[1:])
            ):
                ax, ay = _local_vector(start, point)
                bx, by = _local_vector(end, point)
                dx, dy = bx - ax, by - ay
                length_squared = dx * dx + dy * dy
                if not length_squared:
                    continue
                amount = max(0, min(1, -(ax * dx + ay * dy) / length_squared))
                projection = (ax + amount * dx, ay + amount * dy)
                distance = math.hypot(*projection)
                key = (distance, road["id"], line_index, segment_index)
                if best is None or key < best[0]:
                    length = math.sqrt(length_squared)
                    best = (key, projection, (dx / length, dy / length))
    if best is None or best[0][0] > NAME_MATCH_DISTANCE_METERS:
        return None
    return best[1], best[2]


def _median(values):
    ordered = sorted(values)
    middle = len(ordered) // 2
    return (
        ordered[middle]
        if len(ordered) % 2
        else (ordered[middle - 1] + ordered[middle]) / 2
    )


def _is_row_gap_candidate(
    candidate,
    address_item,
    roads,
    overture_index,
    addressed_overture_ids,
):
    geometry = candidate["geometry"]
    center = _building_point(geometry)
    nearby_overture = overture_index.nearby(center, ROW_GAP_LOCAL_RADIUS_METERS)
    duplicate_overture = overture_index.intersecting(
        _geometry_bbox(geometry),
        FEMA_DUPLICATE_METERS,
    )
    if min(
        (
            _mutual_centroid_to_footprint_distance(
                geometry,
                building["geometry"],
            )
            for building in duplicate_overture
        ),
        default=math.inf,
    ) <= FEMA_DUPLICATE_METERS:
        return False
    road_match = _nearest_named_road_tangent(
        center,
        address_item["properties"]["street"],
        roads,
    )
    if road_match is None:
        return False
    road_projection, tangent = road_match
    candidate_side = tangent[0] * -road_projection[1] - tangent[1] * -road_projection[0]
    if abs(candidate_side) < 1:
        return False
    candidate_setback = abs(candidate_side)
    local = []
    for building in nearby_overture:
        building_center = _building_point(building["geometry"])
        x, y = _local_vector(building_center, center)
        distance = math.hypot(x, y)
        along = x * tangent[0] + y * tangent[1]
        offset_x = x - road_projection[0]
        offset_y = y - road_projection[1]
        side = tangent[0] * offset_y - tangent[1] * offset_x
        area = _geometry_area_square_meters(building["geometry"])
        if (
            distance <= ROW_GAP_LOCAL_RADIUS_METERS
            and abs(along) <= ROW_GAP_MAX_ALONG_METERS
            and side * candidate_side > 0
            and ROW_GAP_MIN_LOCAL_AREA_SQUARE_METERS
            <= area
            <= ROW_GAP_MAX_LOCAL_AREA_SQUARE_METERS
        ):
            local.append(
                {
                    "along": along,
                    "setback_difference": abs(abs(side) - candidate_setback),
                    "area": area,
                    "addressed": building["id"] in addressed_overture_ids,
                }
            )
    if not local:
        return False
    row_neighbors = [
        item
        for item in local
        if item["addressed"]
        and item["setback_difference"] <= ROW_GAP_MAX_SETBACK_DIFFERENCE_METERS
    ]
    before = [item for item in row_neighbors if item["along"] < 0]
    after = [item for item in row_neighbors if item["along"] > 0]
    if not before or not after:
        return False
    before_neighbor = max(before, key=lambda item: item["along"])
    after_neighbor = min(after, key=lambda item: item["along"])
    if (
        abs(before_neighbor["along"]) > ROW_GAP_MAX_NEIGHBOR_METERS
        or after_neighbor["along"] > ROW_GAP_MAX_NEIGHBOR_METERS
    ):
        return False
    local_median = _median([item["area"] for item in local])
    candidate_area = _geometry_area_square_meters(geometry)
    return (
        ROW_GAP_MIN_AREA_RATIO
        <= candidate_area / local_median
        <= ROW_GAP_MAX_AREA_RATIO
        and _geometry_compactness(geometry) >= ROW_GAP_MIN_COMPACTNESS
    )


def _nearby_feature(point, feature_index):
    candidates = feature_index.nearby(point, MAP_BUILDING_MATCH_METERS)
    if not candidates:
        return math.inf, None
    return min(
        (
            (_geometry_distance(point, feature["geometry"]), feature)
            for feature in candidates
        ),
        key=lambda item: (item[0], item[1]["id"]),
    )


def _iso_date(value):
    if value is None:
        return None
    try:
        if isinstance(value, (int, float)):
            return datetime.fromtimestamp(value / 1000, timezone.utc).isoformat()
        parsed = datetime.fromisoformat(value)
    except (TypeError, ValueError, OverflowError, OSError):
        return None
    return parsed.isoformat() if parsed.tzinfo else None


def select_map_buildings(
    addresses,
    overture_buildings,
    fema_buildings,
    roads=(),
    include_metrics=False,
):
    overture = []
    seen_overture = set()
    for building in overture_buildings:
        if building.get("id") in seen_overture or not building.get("geometry"):
            continue
        seen_overture.add(building["id"])
        overture.append({**building, "_bbox": _geometry_bbox(building["geometry"])})
    fema = [
        {**building, "_bbox": _geometry_bbox(building["geometry"])}
        for building in fema_buildings
        if building.get("id") and building.get("geometry")
    ]
    overture_index = SpatialIndex(overture, lambda item: item["_bbox"])
    fema_index = SpatialIndex(fema, lambda item: item["_bbox"])
    roads_by_core = {}
    for road in roads:
        name = _display_name(road)
        if name:
            roads_by_core.setdefault(_street_name_core(name), []).append(road)
    fallbacks = {}
    direct_fallback_ids = set()
    row_gap_fallback_ids = set()
    row_gap_candidates = {}
    addressed_overture_ids = set()
    for address_item in sorted(
        (
            item
            for item in addresses
            if item.get("id")
            and item.get("properties", {}).get("number")
            and item.get("geometry", {}).get("type") == "Point"
        ),
        key=lambda item: item["id"],
    ):
        point = address_item["geometry"]["coordinates"]
        overture_distance, overture_building = _nearby_feature(point, overture_index)
        if overture_distance <= MAP_BUILDING_MATCH_METERS:
            if overture_building is not None:
                addressed_overture_ids.add(overture_building["id"])
            fema_distance, fema_building = _nearby_feature(point, fema_index)
            if fema_building is not None and fema_distance <= MAP_BUILDING_MATCH_METERS:
                row_gap_candidates.setdefault(
                    fema_building["id"],
                    (fema_building, address_item, fema_distance),
                )
            continue
        fema_distance, fema_building = _nearby_feature(point, fema_index)
        if fema_building is None:
            continue
        properties = fema_building.get("properties", {})
        if (
            fema_distance > MAP_BUILDING_MATCH_METERS
            or properties.get("PRIM_OCC") != "Single Family Dwelling"
            or bool(properties.get("OUTBLDG"))
        ):
            continue
        fallbacks.setdefault(
            fema_building["id"],
            {
                "source": "fema",
                "sourceId": fema_building["id"],
                "geometry": fema_building["geometry"],
                "fema": {
                    "addressSourceId": address_item["id"],
                    "distanceMeters": round(fema_distance, 3),
                    "occupancy": "Single Family Dwelling",
                    "outbuilding": False,
                    "source": properties.get("SOURCE"),
                    "productDate": _iso_date(properties.get("PROD_DATE")),
                    "imageDate": _iso_date(properties.get("IMAGE_DATE")),
                },
            },
        )
        direct_fallback_ids.add(fema_building["id"])
    for source_id, (fema_building, address_item, fema_distance) in sorted(
        row_gap_candidates.items()
    ):
        properties = fema_building.get("properties", {})
        if (
            source_id in fallbacks
            or properties.get("PRIM_OCC") != "Single Family Dwelling"
            or bool(properties.get("OUTBLDG"))
            or not _is_row_gap_candidate(
                fema_building,
                address_item,
                roads_by_core.get(
                    _street_name_core(address_item["properties"]["street"]),
                    (),
                ),
                overture_index,
                addressed_overture_ids,
            )
        ):
            continue
        fallbacks[source_id] = {
            "source": "fema",
            "sourceId": source_id,
            "geometry": fema_building["geometry"],
            "fema": {
                "addressSourceId": address_item["id"],
                "distanceMeters": round(fema_distance, 3),
                "occupancy": "Single Family Dwelling",
                "outbuilding": False,
                "source": properties.get("SOURCE"),
                "productDate": _iso_date(properties.get("PROD_DATE")),
                "imageDate": _iso_date(properties.get("IMAGE_DATE")),
            },
        }
        row_gap_fallback_ids.add(source_id)
    result = [
        {
            "source": "overture",
            "sourceId": building["id"],
            "geometry": building["geometry"],
            "fema": None,
        }
        for building in overture
    ]
    result.extend(fallbacks.values())
    result = sorted(result, key=lambda item: (item["source"], item["sourceId"]))
    if not include_metrics:
        return result
    return result, {
        "rawOvertureBuildings": len(overture),
        "rawFemaStructures": len(fema),
        "selectedOvertureBuildings": len(overture),
        "directFemaGapFills": len(direct_fallback_ids),
        "rowGapFemaGapFills": len(row_gap_fallback_ids),
        "femaResolvedBuildings": len(fallbacks),
        "selectedMapBuildings": len(result),
    }


def _apartment_address(address_item):
    if not (address_item["number"] and address_item["street"]):
        return None
    locality = address_item["locality"]
    parts = [
        " ".join(
            part
            for part in [address_item["number"], address_item["street"]]
            if part
        ),
        locality,
        address_item["postcode"],
    ]
    value = ", ".join(part for part in parts if part)
    return value or None


def _apartment_evidence(addresses, buildings, address_index=None):
    apartment_buildings = [
        item
        for item in buildings
        if item["properties"].get("class") in APARTMENT_BUILDING_CLASSES
        and item["geometry"]["type"] in {"Polygon", "MultiPolygon"}
    ]
    used_indexes = set()
    evidence = []
    for building in apartment_buildings:
        polygons = (
            [building["geometry"]["coordinates"]]
            if building["geometry"]["type"] == "Polygon"
            else building["geometry"]["coordinates"]
        )
        candidates = (
            address_index.intersecting(_geometry_bbox(building["geometry"]))
            if address_index is not None
            else addresses
        )
        contained = [
            item
            for item in candidates
            if any(
                _point_in_ring(item["point"], polygon[0])
                for polygon in polygons
            )
        ]
        by_premise = {}
        for item in contained:
            by_premise.setdefault(item["premise_key"], []).append(item)
            used_indexes.add(item["index"])
        selected = (
            min(
                by_premise.values(),
                key=lambda group: (-len(group), group[0]["premise_key"]),
            )
            if by_premise
            else []
        )
        units = {
            item["unit"].strip().casefold()
            for item in selected
            if item["unit"] and item["unit"].strip()
        }
        point = (
            selected[0]["point"]
            if selected
            else _building_point(building["geometry"])
        )
        evidence.append(
            {
                "id": f"overture-apartment-building:{building['id']}",
                "sourceId": building["id"],
                "address": _apartment_address(selected[0]) if selected else None,
                "position": point,
                "geometry": building["geometry"],
                "apartmentBuilding": True,
                "distinctUnits": len(units),
            }
        )

    by_premise = {}
    for item in addresses:
        if item["index"] not in used_indexes:
            by_premise.setdefault(item["premise_key"], []).append(item)
    for premise_key, group in sorted(by_premise.items()):
        if not (group[0]["number"] and group[0]["street"]):
            continue
        units = {
            item["unit"].strip().casefold()
            for item in group
            if item["unit"] and item["unit"].strip()
        }
        if len(units) < 5:
            continue
        source_id = re.sub(r"[^a-z0-9|]+", "-", premise_key).strip("-")
        used_indexes.update(item["index"] for item in group)
        point = [
            sum(item["point"][0] for item in group) / len(group),
            sum(item["point"][1] for item in group) / len(group),
        ]
        evidence.append(
            {
                "id": f"overture-apartment-address:{source_id}",
                "sourceId": source_id,
                "address": _apartment_address(group[0]),
                "position": point,
                "geometry": None,
                "apartmentBuilding": False,
                "distinctUnits": len(units),
            }
        )
    return sorted(
        evidence,
        key=lambda item: (
            not item["apartmentBuilding"],
            item["id"],
        ),
    ), used_indexes


def _source_tag_value(source_tags, key):
    if isinstance(source_tags, dict):
        value = source_tags.get(key)
        return value if isinstance(value, str) else None
    for item in source_tags or []:
        if not isinstance(item, dict):
            continue
        item_key = item.get("key", item.get("k"))
        if item_key == key:
            value = item.get("value", item.get("v"))
            return value if isinstance(value, str) else None
    return None


def _apartment_area_name(properties):
    names = properties.get("names") or {}
    primary = names.get("primary") if isinstance(names, dict) else None
    if isinstance(primary, str) and primary.strip():
        return primary.strip()
    if isinstance(primary, dict):
        value = primary.get("value")
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _apartment_area_address(properties):
    tags = properties.get("source_tags")
    full = _source_tag_value(tags, "addr:full")
    if full and full.strip():
        return full.strip()
    street = _source_tag_value(tags, "addr:street")
    number = _source_tag_value(tags, "addr:housenumber")
    city = _source_tag_value(tags, "addr:city")
    postcode = _source_tag_value(tags, "addr:postcode")
    street_line = " ".join(part.strip() for part in [number, street] if part and part.strip())
    value = ", ".join(part.strip() for part in [street_line, city, postcode] if part and part.strip())
    return value or None


def _geometry_contains_point(geometry, point):
    polygons = (
        [geometry["coordinates"]]
        if geometry["type"] == "Polygon"
        else geometry["coordinates"]
    )
    return any(_point_in_ring(point, polygon[0]) for polygon in polygons)


def _apartment_sites(evidence, apartment_areas=None):
    assigned = set()
    sites = []
    for area in sorted(apartment_areas or [], key=lambda item: item["id"]):
        geometry = area.get("geometry") or {}
        properties = area.get("properties") or {}
        if (
            geometry.get("type") not in {"Polygon", "MultiPolygon"}
            or (_source_tag_value(properties.get("source_tags"), "residential") or "").casefold()
            != "apartments"
        ):
            continue
        members = [
            item
            for item in evidence
            if item["id"] not in assigned
            and _geometry_contains_point(geometry, item["position"])
        ]
        if not members:
            continue
        assigned.update(item["id"] for item in members)
        sites.append(
            {
                "id": f"overture-apartment-area:{area['id']}",
                "sourceId": area["id"],
                "name": _apartment_area_name(properties),
                "address": _apartment_area_address(properties),
                "position": _building_point(geometry),
                "boundary": geometry,
                "groupingKind": "source_boundary",
                "members": members,
            }
        )
    sites.extend(
        {
            "id": item["id"],
            "sourceId": item["sourceId"],
            "name": None,
            "address": item["address"],
            "position": item["position"],
            "boundary": None,
            "groupingKind": "ungrouped",
            "members": [item],
        }
        for item in evidence
        if item["id"] not in assigned
    )
    return sorted(
        sites,
        key=lambda item: (
            item["groupingKind"] != "source_boundary",
            not item["members"][0]["apartmentBuilding"],
            item["id"],
        ),
    )


def _split_overfull_segment(segment):
    if segment["address_count"] <= MAX_SEGMENT_HOMES:
        return [segment]
    ordered = sorted(
        segment["homes"],
        key=lambda home: (
            _distance_along_line(home["position"], segment["coordinates"]),
            home["position"],
            (home["address"] or {}).get("number") or "",
        ),
    )
    chunks = [
        ordered[index : index + MAX_SEGMENT_HOMES]
        for index in range(0, len(ordered), MAX_SEGMENT_HOMES)
    ]
    total_length = sum(
        _segment_length(start, end)
        for start, end in zip(segment["coordinates"], segment["coordinates"][1:])
    )
    if total_length:
        targets = []
        for index in range(1, len(chunks)):
            previous = _distance_along_line(
                chunks[index - 1][-1]["position"], segment["coordinates"]
            )
            following = _distance_along_line(
                chunks[index][0]["position"], segment["coordinates"]
            )
            candidate = (previous + following) / 2 / total_length
            minimum = targets[-1] + 1e-9 if targets else 1e-9
            maximum = 1 - (len(chunks) - index) * 1e-9
            targets.append(max(minimum, min(candidate, maximum)))
        parts = _connector_parts(
            [segment["coordinates"]],
            [
                {"connector_id": f"capacity-{index}", "at": target}
                for index, target in enumerate(targets)
            ],
        )[0]
    else:
        parts = [segment["coordinates"] for _ in chunks]
    return [
        {
            **segment,
            "coordinates": coordinates,
            "address_count": len(homes),
            "homes": homes,
            "addresses": [
                home["address"] for home in homes if home["address"] is not None
            ],
            "capacity_part_index": index,
        }
        for index, (coordinates, homes) in enumerate(zip(parts, chunks))
    ]


def _assign_road_groups(segments):
    parents = list(range(len(segments)))

    def find(index):
        while parents[index] != index:
            parents[index] = parents[parents[index]]
            index = parents[index]
        return index

    def union(first, second):
        first_root = find(first)
        second_root = find(second)
        if first_root != second_root:
            parents[max(first_root, second_root)] = min(first_root, second_root)

    endpoint_members = {}
    for index, segment in enumerate(segments):
        for point in (segment["coordinates"][0], segment["coordinates"][-1]):
            key = (round(point[0], 7), round(point[1], 7))
            endpoint_members.setdefault(key, []).append(index)

    for members in endpoint_members.values():
        named = {}
        unnamed = []
        for index in members:
            segment = segments[index]
            if segment["has_name_evidence"]:
                named.setdefault(segment["canonical_name"], []).append(index)
            else:
                unnamed.append(index)
        for matching in named.values():
            for index in matching[1:]:
                union(matching[0], index)
        if not named and len(unnamed) == 2:
            union(unnamed[0], unnamed[1])
    grouped_ids = {}
    for index, segment in enumerate(segments):
        grouped_ids.setdefault(find(index), []).append(segment["segment_id"])
    group_id_by_root = {
        root: f"road-group:{min(member_ids)}"
        for root, member_ids in grouped_ids.items()
    }
    for index, segment in enumerate(segments):
        segment["road_group_id"] = group_id_by_root[find(index)]


def _normalize_sources(roads, addresses, buildings=None, apartment_areas=None):
    buildings = buildings or []
    segments = []
    candidate_classes = ALWAYS_KEEP | KEEP_WITH_ADDRESS
    source_addresses = []
    for index, address_feature in enumerate(addresses):
        properties = address_feature["properties"]
        point = address_feature["geometry"]["coordinates"]
        canonical_name = canonical_street_name(properties["street"])
        number = (properties.get("number") or "").strip().casefold()
        levels = properties.get("address_levels") or []
        locality = properties.get("postal_city") or next(
            (
                level.get("value")
                for level in reversed(levels)
                if level and level.get("value")
            ),
            None,
        )
        postcode = (properties.get("postcode") or "").strip()
        source_addresses.append(
            {
                "id": str(index),
                "index": index,
                "number": properties.get("number"),
                "street": properties["street"],
                "canonical_name": canonical_name,
                "locality": locality,
                "postcode": properties.get("postcode"),
                "unit": properties.get("unit"),
                "premise_key": "|".join([canonical_name, number, postcode.casefold()]),
                "point": point,
            }
        )
    source_address_index = SpatialIndex(
        source_addresses,
        lambda item: [*item["point"], *item["point"]],
    )
    apartment_evidence, apartment_address_indexes = _apartment_evidence(
        source_addresses,
        buildings,
        source_address_index,
    )
    apartment_sites = _apartment_sites(apartment_evidence, apartment_areas)
    footprint_addresses = []
    address_keys = set()
    for item in source_addresses:
        if item["index"] in apartment_address_indexes:
            continue
        number = (item["number"] or "").strip().casefold()
        key = (
            item["canonical_name"],
            number,
            (item["postcode"] or "").strip().casefold(),
            *((round(item["point"][0], 7), round(item["point"][1], 7)) if not number else ()),
        )
        if key not in address_keys:
            address_keys.add(key)
            footprint_addresses.append(item)
    footprint_address_index = SpatialIndex(
        footprint_addresses,
        lambda item: [*item["point"], *item["point"]],
    )
    inferred_roads = 0

    for road_feature in roads:
        road_class = road_feature["properties"]["class"]
        name = _display_name(road_feature)
        if name is None and road_class in ALWAYS_KEEP:
            nearby = [
                address_item
                for address_item in footprint_address_index.intersecting(
                    _line_geometry_bbox(road_feature["geometry"]),
                    MAX_ADDRESS_DISTANCE_METERS,
                )
                if min(
                    _distance_to_line(address_item["point"], line)
                    for line in _lines(road_feature["geometry"])
                )
                <= MAX_ADDRESS_DISTANCE_METERS
            ]
            name = _supported_address_name(nearby, 3)
            if name:
                inferred_roads += 1
        has_name_evidence = name is not None
        if name is None:
            name = "Unnamed road"
        parts = [
            part
            for line in _lines(road_feature["geometry"])
            for part in _split_turns(line)
        ]
        for part_index, coordinates in enumerate(parts):
            segment_id = f"overture:{road_feature['id']}:{part_index}"
            segments.append(
                {
                    "segment_id": segment_id,
                    "source_id": road_feature["id"],
                    "part_index": part_index,
                    "road_class": road_class,
                    "street_name": name,
                    "canonical_name": canonical_street_name(name),
                    "has_name_evidence": has_name_evidence,
                    "coordinates": coordinates,
                    "address_count": 0,
                    "addresses": [],
                    "homes": [],
                    "residential_building_count": 0,
                }
            )

    segment_index = SpatialIndex(segments, _segment_bbox)
    segments_by_name = {}
    segments_by_core = {}
    for segment in segments:
        if (
            segment["road_class"] not in candidate_classes
            or not segment["has_name_evidence"]
        ):
            continue
        segments_by_name.setdefault(segment["canonical_name"], []).append(segment)
        name_core = _street_name_core(segment["street_name"])
        if name_core:
            segments_by_core.setdefault(name_core, []).append(segment)

    assigned_address_indexes = set()
    spatially_assigned_addresses = 0

    def retain_address(segment, address_item):
        retained_address = {
            "number": address_item["number"],
            "street": address_item["street"],
            "locality": address_item["locality"],
            "postcode": address_item["postcode"],
            "position": address_item["point"],
        }
        segment["address_count"] += 1
        segment["addresses"].append(retained_address)
        segment["homes"].append(
            {"position": address_item["point"], "address": retained_address}
        )
        assigned_address_indexes.add(address_item["index"])

    for address_item in footprint_addresses:
        candidates = segments_by_name.get(address_item["canonical_name"], ())
        nearest = None
        matched_by_exact_name = False
        if candidates:
            nearest = min(
                candidates,
                key=lambda segment: (
                    _distance_to_line(address_item["point"], segment["coordinates"]),
                    segment["source_id"],
                    segment["part_index"],
                ),
            )
            if (
                _distance_to_line(address_item["point"], nearest["coordinates"])
                > MAX_ADDRESS_DISTANCE_METERS
            ):
                nearest = None
            else:
                matched_by_exact_name = True
        if nearest is None and not candidates:
            name_core = _street_name_core(address_item["street"])
            if name_core:
                nearest = _nearest_unambiguous_segment(
                    address_item["point"],
                    [
                        segment
                        for segment in segments_by_core.get(name_core, ())
                        if _directions_compatible(
                            address_item["street"],
                            segment["street_name"],
                        )
                    ],
                    NAME_MATCH_DISTANCE_METERS,
                    NAME_MATCH_MARGIN_METERS,
                )
        if nearest is not None and not matched_by_exact_name:
            spatially_assigned_addresses += 1
        if nearest is not None:
            retain_address(nearest, address_item)

    unmatched_by_name = {}
    for address_item in footprint_addresses:
        if address_item["index"] not in assigned_address_indexes:
            unmatched_by_name.setdefault(address_item["canonical_name"], []).append(
                address_item
            )

    for same_named_addresses in unmatched_by_name.values():
        for address_group in _address_clusters(same_named_addresses):
            if len(address_group) < 3:
                continue
            group_bbox = [
                min(item["point"][0] for item in address_group),
                min(item["point"][1] for item in address_group),
                max(item["point"][0] for item in address_group),
                max(item["point"][1] for item in address_group),
            ]
            aligned_segments = [
                segment
                for segment in segment_index.intersecting(
                    group_bbox,
                    NAME_MATCH_DISTANCE_METERS,
                )
                if not segment["has_name_evidence"]
                and _address_group_aligns_with_segment(address_group, segment)
            ]
            choices = [
                (
                    address_item,
                    _nearest_unambiguous_segment(
                        address_item["point"],
                        aligned_segments,
                        NAME_MATCH_DISTANCE_METERS,
                        0,
                    ),
                )
                for address_item in address_group
            ]
            source_counts = {}
            for _, segment in choices:
                if segment is not None:
                    source_counts[segment["source_id"]] = (
                        source_counts.get(segment["source_id"], 0) + 1
                    )
            for address_item, segment in choices:
                if segment is not None and source_counts[segment["source_id"]] >= 2:
                    retain_address(segment, address_item)
                    spatially_assigned_addresses += 1

    for address_item in footprint_addresses:
        if (
            address_item["index"] in assigned_address_indexes
            or len(unmatched_by_name[address_item["canonical_name"]]) >= 3
        ):
            continue
        name_core = _street_name_core(address_item["street"])
        compatible_segments = [
            segment
            for segment in segment_index.nearby(
                address_item["point"],
                MAX_ADDRESS_DISTANCE_METERS,
            )
            if segment["road_class"] in candidate_classes
            and (
                not segment["has_name_evidence"]
                or (
                    _directions_compatible(
                        address_item["street"],
                        segment["street_name"],
                    )
                    and (
                        not segment["addresses"]
                        or any(
                            _street_name_core(assigned["street"]) == name_core
                            for assigned in segment["addresses"]
                        )
                    )
                )
            )
        ]
        nearest = _nearest_unambiguous_segment(
            address_item["point"],
            compatible_segments,
        )
        if nearest is not None:
            retain_address(nearest, address_item)
            spatially_assigned_addresses += 1

    for segment in segments:
        if not segment["addresses"] or any(
            canonical_street_name(address_item["street"]) == segment["canonical_name"]
            for address_item in segment["addresses"]
        ):
            continue
        name = _supported_address_name(
            segment["addresses"],
            2 if segment["has_name_evidence"] else 3,
        )
        if name:
            segment["street_name"] = name
            segment["canonical_name"] = canonical_street_name(name)
            segment["has_name_evidence"] = True
            inferred_roads += 1

    residential_buildings = []
    building_ids = set()
    for item in buildings:
        if (
            item["id"] not in building_ids
            and item["properties"].get("class") in RESIDENTIAL_BUILDING_CLASSES
            and item["geometry"]["type"] in {"Polygon", "MultiPolygon"}
        ):
            residential_buildings.append(item)
            building_ids.add(item["id"])
    fallback_buildings = 0
    unmatched_residential_buildings = 0
    for building in residential_buildings:
        point = _building_point(building["geometry"])
        nearest = _nearest_unambiguous_segment(
            point,
            [
                segment
                for segment in segment_index.nearby(
                    point,
                    MAX_ADDRESS_DISTANCE_METERS,
                )
                if segment["road_class"] in candidate_classes
            ],
        )
        if nearest is None:
            unmatched_residential_buildings += 1
            continue
        nearest["residential_building_count"] += 1
        if _building_has_address(
            building,
            point,
            footprint_addresses,
            footprint_address_index,
        ):
            continue
        nearest["address_count"] += 1
        nearest["homes"].append({"position": point, "address": None})
        fallback_buildings += 1

    building_address_disagreements = sum(
        1
        for segment in segments
        if max(len(segment["addresses"]), segment["residential_building_count"]) >= 5
        and abs(len(segment["addresses"]) - segment["residential_building_count"])
        > max(
            10,
            max(len(segment["addresses"]), segment["residential_building_count"])
            * 0.5,
        )
    )

    segments = [
        split
        for segment in segments
        for split in _split_overfull_segment(segment)
    ]
    source_parts = {}
    for segment in segments:
        source_parts.setdefault(segment["source_id"], []).append(segment)
    for source_segments in source_parts.values():
        source_segments.sort(
            key=lambda segment: (
                segment["part_index"],
                segment.get("capacity_part_index", 0),
            )
        )
        for part_index, segment in enumerate(source_segments):
            segment["part_index"] = part_index
            segment["segment_id"] = f"overture:{segment['source_id']}:{part_index}"

    _assign_road_groups(segments)
    populated_unnamed_roads = len(
        {
            segment["road_group_id"]
            for segment in segments
            if not segment["has_name_evidence"] and segment["address_count"] > 0
        }
    )

    unresolved_counts = {}
    for address_item in footprint_addresses:
        if address_item["index"] not in assigned_address_indexes:
            unresolved_counts[address_item["canonical_name"]] = (
                unresolved_counts.get(address_item["canonical_name"], 0) + 1
            )
    unresolved_clusters = [
        (name, count)
        for name, count in sorted(unresolved_counts.items())
        if count >= 3
    ]
    warnings = []
    if not footprint_addresses and segments:
        warnings.append("No usable address points were available for this territory.")
    elif footprint_addresses:
        assignment_rate = len(assigned_address_indexes) / len(footprint_addresses)
        if assignment_rate < 0.95:
            warnings.append(
                "Address matching is below the 95% reliability target "
                f"({assignment_rate:.1%} matched)."
            )
    if unmatched_residential_buildings:
        warnings.append(
            f"{unmatched_residential_buildings} residential building "
            f"{'footprint' if unmatched_residential_buildings == 1 else 'footprints'} "
            "could not be matched to a road."
        )
    if populated_unnamed_roads:
        warnings.append(
            f"{populated_unnamed_roads} populated road "
            f"{'group' if populated_unnamed_roads == 1 else 'groups'} still "
            f"{'has' if populated_unnamed_roads == 1 else 'have'} no supported street name."
        )
    if building_address_disagreements:
        warnings.append(
            f"{building_address_disagreements} road "
            f"{'group has' if building_address_disagreements == 1 else 'groups have'} "
            "materially different address and residential-building counts."
        )

    result = []
    for segment in sorted(
        segments,
        key=lambda item: (
            item["canonical_name"],
            item["source_id"],
            item["part_index"],
        ),
    ):
        result.append(
            {
                "id": segment["segment_id"],
                "sourceSegmentId": segment["source_id"],
                "roadGroupId": segment["road_group_id"],
                "roadClass": segment["road_class"],
                "streetName": segment["street_name"],
                "geometry": {
                    "type": "LineString",
                    "coordinates": segment["coordinates"],
                },
                "estimatedHomes": segment["address_count"],
                # A blank street still counts as a home but is not a usable address.
                "addresses": sorted(
                    (item for item in segment["addresses"] if item["street"].strip()),
                    key=lambda item: (
                        item["street"].casefold(),
                        item["number"] is None,
                        item["number"] or "",
                        item["postcode"] or "",
                        item["position"],
                    ),
                ),
                "activationKind": (
                    "automatic"
                    if segment["has_name_evidence"]
                    and keep_segment(segment["road_class"], segment["address_count"])
                    else "hidden"
                ),
            }
        )
    return NormalizedImportResult(
        _segments=result,
        _apartment_sites=apartment_sites,
        _quality={
            "totalAddresses": len(footprint_addresses),
            "assignedAddresses": len(assigned_address_indexes),
            "spatiallyAssignedAddresses": spatially_assigned_addresses,
            "inferredRoads": inferred_roads,
            "unmatchedAddresses": len(footprint_addresses)
            - len(assigned_address_indexes),
            "unresolvedClusters": len(unresolved_clusters),
            "totalResidentialBuildings": len(residential_buildings),
            "fallbackBuildings": fallback_buildings,
            "unmatchedResidentialBuildings": unmatched_residential_buildings,
            "populatedUnnamedRoads": populated_unnamed_roads,
            "buildingAddressDisagreements": building_address_disagreements,
            "warnings": warnings,
        },
    )


def _benchmark_classification(
    address_assignment_rate,
    road_representation_rate,
    road_name_accuracy,
    segment_count_accuracy,
    severe_outliers,
    evaluated_segments,
):
    severe_rate = severe_outliers / evaluated_segments if evaluated_segments else 0
    high_confidence_failures = [
        name
        for name, failed in (
            ("addressAssignmentRate", address_assignment_rate < 0.95),
            ("roadRepresentationRate", road_representation_rate < 0.99),
            ("roadNameAccuracy", road_name_accuracy < 0.98),
            ("segmentCountAccuracy", segment_count_accuracy < 0.9),
            ("severeOutlierRate", severe_outliers > 0),
        )
        if failed
    ]
    usable_failures = [
        name
        for name, failed in (
            ("addressAssignmentRate", address_assignment_rate < 0.9),
            ("roadRepresentationRate", road_representation_rate < 0.99),
            ("roadNameAccuracy", road_name_accuracy < 0.9),
            ("segmentCountAccuracy", segment_count_accuracy < 0.85),
            ("severeOutlierRate", severe_rate > 0.03),
        )
        if failed
    ]
    return {
        "severeOutlierRate": severe_rate,
        "highConfidenceFailedMetrics": high_confidence_failures,
        "usableFailedMetrics": usable_failures,
        "classification": (
            "high_confidence"
            if not high_confidence_failures
            else "usable_with_warnings"
            if not usable_failures
            else "below_usable_floor"
        ),
    }


def _benchmark_metrics(normalized, reference_addresses):
    reference_groups = {}
    for item in reference_addresses:
        properties = item["properties"]
        key = (
            canonical_street_name(properties["street"]),
            (properties.get("number") or "").strip().casefold(),
            str(properties.get("postcode") or "").strip().casefold(),
        )
        reference_groups.setdefault(key, []).append(item)
    apartment_premises = set()
    for site in normalized._apartment_sites:
        for member in site.get("members", []):
            address_value = member.get("address")
            if not address_value:
                continue
            premise = address_value.split(",", 1)[0].strip().split(maxsplit=1)
            if len(premise) == 2:
                apartment_premises.add(
                    (canonical_street_name(premise[1]), premise[0].casefold())
                )
    all_reference = [
        min(
            group,
            key=lambda item: tuple(item["geometry"]["coordinates"]),
        )
        for _, group in sorted(reference_groups.items())
    ]
    reference = [
        item
        for item in all_reference
        if (
            canonical_street_name(item["properties"]["street"]),
            (item["properties"].get("number") or "").strip().casefold(),
        )
        not in apartment_premises
    ]
    duplicate_points_by_key = {
        key: len(group) - 1 for key, group in reference_groups.items()
    }
    segments = [
        {
            "id": item["id"],
            "street_name": item["streetName"],
            "canonical_name": canonical_street_name(item["streetName"]),
            "source_segment_id": item["sourceSegmentId"],
            "coordinates": item["geometry"]["coordinates"],
            "estimated_homes": item["estimatedHomes"],
        }
        for item in normalized._segments
    ]
    addresses_by_name = {}
    for item in reference:
        name = canonical_street_name(item["properties"]["street"])
        if name:
            addresses_by_name.setdefault(name, []).append(item)
    known_names = {
        name for name, items in addresses_by_name.items() if len(items) >= 3
    }
    represented_names = set()
    correct_names = set()
    reference_counts = {}
    reference_details = {}
    for name in known_names:
        for item in addresses_by_name[name]:
            point = item["geometry"]["coordinates"]
            nearby = sorted(
                (
                    _distance_to_line(point, segment["coordinates"]),
                    segment["id"],
                    segment,
                )
                for segment in segments
            )
            nearby = [
                candidate
                for candidate in nearby
                if candidate[0] <= MAX_ADDRESS_DISTANCE_METERS
            ]
            if not nearby:
                continue
            represented_names.add(name)
            matching = [
                candidate
                for candidate in nearby
                if _street_names_equivalent(candidate[2]["canonical_name"], name)
            ]
            if matching:
                correct_names.add(name)
                selected = matching[0][2]
            elif len(nearby) == 1 or nearby[1][0] - nearby[0][0] >= SPATIAL_MATCH_MARGIN_METERS:
                selected = nearby[0][2]
            else:
                continue
            reference_counts[selected["id"]] = reference_counts.get(selected["id"], 0) + 1
            key = (
                name,
                (item["properties"].get("number") or "").strip().casefold(),
                str(item["properties"].get("postcode") or "").strip().casefold(),
            )
            reference_details.setdefault(selected["id"], []).append(
                {
                    "point": point,
                    "duplicate_points": duplicate_points_by_key.get(key, 0),
                    "competing_names": sorted(
                        {
                            candidate[2]["street_name"]
                            for candidate in nearby
                            if candidate[2]["street_name"]
                        }
                    ),
                }
            )

    segments_by_id = {segment["id"]: segment for segment in segments}
    accurate_segments = 0
    severe_outliers = 0
    severe_outlier_segments = []
    for segment_id, expected in reference_counts.items():
        segment = segments_by_id[segment_id]
        actual = segment["estimated_homes"]
        error = abs(actual - expected)
        if error <= max(3, expected * 0.2):
            accurate_segments += 1
        if error > max(10, expected * 0.5):
            severe_outliers += 1
            details = reference_details[segment_id]
            severe_outlier_segments.append(
                {
                    "segmentId": segment_id,
                    "sourceSegmentId": segment["source_segment_id"],
                    "streetName": segment["street_name"],
                    "coordinates": segment["coordinates"][0],
                    "competingStreetNames": sorted(
                        {
                            name
                            for detail in details
                            for name in detail["competing_names"]
                        }
                    ),
                    "expectedPremises": expected,
                    "duplicateReferencePoints": sum(
                        detail["duplicate_points"] for detail in details
                    ),
                    "expectedHomes": expected,
                    "estimatedHomes": actual,
                }
            )

    quality = normalized._quality
    assignment_rate = (
        quality["assignedAddresses"] / quality["totalAddresses"]
        if quality["totalAddresses"]
        else 0
    )
    road_count = len(known_names)
    represented_rate = len(represented_names) / road_count if road_count else 0
    name_rate = len(correct_names) / road_count if road_count else 0
    evaluated_segments = len(reference_counts)
    segment_accuracy = (
        accurate_segments / evaluated_segments if evaluated_segments else 0
    )
    return {
        "referenceAddresses": len(reference),
        "referencePremises": len(all_reference),
        "apartmentReferencePremises": len(all_reference) - len(reference),
        "rawReferencePoints": len(reference_addresses),
        "duplicateReferencePoints": len(reference_addresses) - len(all_reference),
        "knownResidentialRoads": road_count,
        "representedResidentialRoads": len(represented_names),
        "correctlyNamedResidentialRoads": len(correct_names),
        "unrepresentedRoadNames": sorted(known_names - represented_names),
        "incorrectRoadNames": sorted(represented_names - correct_names),
        "evaluatedSegments": evaluated_segments,
        "accurateSegments": accurate_segments,
        "severeOutliers": severe_outliers,
        "severeOutlierSegments": sorted(
            severe_outlier_segments,
            key=lambda item: item["segmentId"],
        ),
        "addressAssignmentRate": assignment_rate,
        "roadRepresentationRate": represented_rate,
        "roadNameAccuracy": name_rate,
        "segmentCountAccuracy": segment_accuracy,
        **_benchmark_classification(
            assignment_rate,
            represented_rate,
            name_rate,
            segment_accuracy,
            severe_outliers,
            evaluated_segments,
        ),
    }


def enclosing_bbox(longitude: float, latitude: float, radius_miles: float):
    angular_distance = radius_miles / EARTH_RADIUS_MILES
    latitude_delta = math.degrees(angular_distance)
    latitude_radians = math.radians(latitude)
    if abs(latitude) + latitude_delta >= 90:
        longitude_delta = 180
    else:
        longitude_delta = math.degrees(
            math.asin(math.sin(angular_distance) / math.cos(latitude_radians))
        )
    # ponytail: read all longitudes at the antimeridian; split the query if that scan matters.
    if longitude - longitude_delta < -180 or longitude + longitude_delta > 180:
        west, east = -180, 180
    else:
        west, east = longitude - longitude_delta, longitude + longitude_delta
    return (
        west,
        max(-90, latitude - latitude_delta),
        east,
        min(90, latitude + latitude_delta),
    )


def _dataset_path(release, dataset):
    return f"{OVERTURE_DATA_URL}/{release}/{dataset}"


_BBOX_FILTER = """
        bbox.xmin <= ? AND bbox.xmax >= ?
        AND bbox.ymin <= ? AND bbox.ymax >= ?
    """


def _read_parquet(path):
    """Read a dataset glob or a list of data files selected from the file index."""
    if isinstance(path, str):
        return f"read_parquet('{path}', hive_partitioning = true)"
    files = ", ".join(f"'{file}'" for file in path)
    return f"read_parquet([{files}], hive_partitioning = true)"


def _indexed_files(connection, release, west, south, east, north):
    """Return each dataset's data files that may intersect the box, from the file index.

    The index only narrows which files DuckDB opens. A dataset is left out, and so
    falls back to its whole-dataset glob, whenever the index cannot be trusted for it.
    """
    collections = ", ".join(f"'{name}'" for name in INDEX_COLLECTIONS.values())
    try:
        rows = connection.execute(
            f"""
            SELECT collection, assets.aws.href
            FROM read_parquet('{OVERTURE_STAC_URL}/{release}/collections.parquet')
            WHERE collection IN ({collections})
              -- A file with a missing index bbox might intersect, so keep it.
              AND coalesce({_BBOX_FILTER}, true)
            """,
            [east, west, north, south],
        ).fetchall()
    except Exception:
        rows = []
    files = {}
    for dataset, collection in INDEX_COLLECTIONS.items():
        directory = dataset.removesuffix("*")
        prefix = f"{OVERTURE_INDEX_HREF_URL}/{release}/{directory}"
        hrefs = [href for name, href in rows if name == collection]
        names = [
            href.removeprefix(prefix)
            for href in hrefs
            if isinstance(href, str) and href.startswith(prefix)
        ]
        # No intersecting file is not proof the area is empty, so it also falls back.
        if not hrefs or len(names) != len(hrefs) or not all(
            re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*\.parquet", name)
            for name in names
        ):
            continue
        # Sorted like the glob, so rows arrive in the same order as a full scan.
        files[dataset] = sorted(
            {f"{OVERTURE_DATA_URL}/{release}/{directory}{name}" for name in names}
        )
    fallback = [
        collection
        for dataset, collection in INDEX_COLLECTIONS.items()
        if dataset not in files
    ]
    if fallback:
        print(
            f"WARNING: Overture file index unusable for {', '.join(fallback)}; "
            "reading whole datasets",
            file=sys.stderr,
            flush=True,
        )
    return files


def query_bbox(connection, path, west, south, east, north, limit=None):
    limit_clause = f"LIMIT {limit:d}" if limit is not None else ""
    parameters = [east, west, north, south]
    # An index-selected file list holds paths from a single dataset directory.
    dataset = path if isinstance(path, str) else path[0]
    if "theme=transportation/type=segment/" in dataset:
        rows = connection.execute(
            f"""
            SELECT id, names, class, connectors, ST_AsGeoJSON(geometry)
            FROM {_read_parquet(path)}
            WHERE subtype = 'road' AND {_BBOX_FILTER}
            {limit_clause}
            """,
            parameters,
        ).fetchall()
        return [
            {
                "id": source_id,
                "properties": {
                    "names": names,
                    "class": road_class,
                    "connectors": [
                        {
                            "connector_id": connector["connector_id"],
                            "at": connector["at"],
                        }
                        for connector in (connectors or [])
                    ],
                },
                "geometry": json.loads(geometry),
            }
            for source_id, names, road_class, connectors, geometry in rows
        ]

    if "theme=buildings/type=building/" in dataset:
        rows = connection.execute(
            f"""
            SELECT id, subtype, class, height, num_floors, ST_AsGeoJSON(geometry)
            FROM {_read_parquet(path)}
            WHERE {_BBOX_FILTER}
            {limit_clause}
            """,
            parameters,
        ).fetchall()
        return [
            {
                "id": source_id,
                "properties": {
                    "subtype": subtype,
                    "class": building_class,
                    "height": height,
                    "num_floors": num_floors,
                },
                "geometry": json.loads(geometry),
            }
            for source_id, subtype, building_class, height, num_floors, geometry in rows
        ]

    rows = connection.execute(
        f"""
        SELECT id, number, street, postal_city, postcode, unit, address_levels,
          ST_AsGeoJSON(geometry)
        FROM {_read_parquet(path)}
        WHERE street IS NOT NULL AND {_BBOX_FILTER}
        {limit_clause}
        """,
        parameters,
    ).fetchall()
    return [
        {
            "id": source_id,
            "properties": {
                "number": number,
                "street": street,
                "postal_city": postal_city,
                "postcode": postcode,
                "unit": unit,
                "address_levels": address_levels or [],
            },
            "geometry": json.loads(geometry),
        }
        for (
            source_id,
            number,
            street,
            postal_city,
            postcode,
            unit,
            address_levels,
            geometry,
        ) in rows
    ]


@contextmanager
def _overture_connection(connection=None):
    if connection is not None:
        yield connection
        return

    import duckdb

    connection = duckdb.connect()
    try:
        # Stored secrets must be disabled before httpfs loads them.
        connection.execute("SET GLOBAL allow_persistent_secrets=false")
        connection.execute("INSTALL spatial; LOAD spatial; INSTALL httpfs; LOAD httpfs")
        # httpfs copies AWS_* variables into global settings. A plain SET is local to
        # this connection, so cursors would still use those credentials and region.
        connection.execute("SET GLOBAL s3_region='us-west-2'")
        connection.execute("SET GLOBAL s3_access_key_id=''")
        connection.execute("SET GLOBAL s3_secret_access_key=''")
        connection.execute("SET GLOBAL s3_session_token=''")
        connection.execute("SET GLOBAL http_timeout=30")
        yield connection
    finally:
        connection.close()


def download_features(
    longitude: float,
    latitude: float,
    radius_miles: float,
    release: str,
    *,
    connection=None,
    files=None,
):
    """Query each dataset's indexed files from `files`, or its whole-dataset glob."""
    files = files or {}
    west, south, east, north = enclosing_bbox(longitude, latitude, radius_miles)
    with _overture_connection(connection) as connection:
        segments = query_bbox(
            connection,
            files.get(SEGMENT_DATASET) or _dataset_path(release, SEGMENT_DATASET),
            west,
            south,
            east,
            north,
        )
        addresses = query_bbox(
            connection,
            files.get(ADDRESS_DATASET) or _dataset_path(release, ADDRESS_DATASET),
            west,
            south,
            east,
            north,
        )
        _report_stage("downloading_buildings")
        buildings = query_bbox(
            connection,
            files.get(BUILDING_DATASET) or _dataset_path(release, BUILDING_DATASET),
            west,
            south,
            east,
            north,
        )
        return segments, addresses, buildings


def query_apartment_areas(connection, path, west, south, east, north, limit=None):
    limit_clause = f"LIMIT {limit:d}" if limit is not None else ""
    rows = connection.execute(
        f"""
        SELECT id, names, source_tags, ST_AsGeoJSON(geometry)
        FROM {_read_parquet(path)}
        WHERE class = 'residential'
          AND lower(CAST(source_tags AS VARCHAR)) LIKE '%apartments%'
          AND bbox.xmin <= ? AND bbox.xmax >= ?
          AND bbox.ymin <= ? AND bbox.ymax >= ?
        {limit_clause}
        """,
        [east, west, north, south],
    ).fetchall()
    return [
        {
            "id": source_id,
            "properties": {"names": names, "source_tags": source_tags},
            "geometry": json.loads(geometry),
        }
        for source_id, names, source_tags, geometry in rows
        if (_source_tag_value(source_tags, "residential") or "").casefold()
        == "apartments"
    ]


def download_apartment_areas(
    longitude: float,
    latitude: float,
    radius_miles: float,
    release: str,
    *,
    connection=None,
    files=None,
):
    with _overture_connection(connection) as connection:
        return query_apartment_areas(
            connection,
            (files or {}).get(LAND_USE_DATASET)
            or _dataset_path(release, LAND_USE_DATASET),
            *enclosing_bbox(longitude, latitude, radius_miles),
        )


def download_overture_features(
    longitude: float, latitude: float, radius_miles: float, release: str
):
    with _overture_connection() as connection:
        files = _indexed_files(
            connection, release, *enclosing_bbox(longitude, latitude, radius_miles)
        )
        features = download_features(
            longitude,
            latitude,
            radius_miles,
            release,
            connection=connection,
            files=files,
        )
        apartment_areas = download_apartment_areas(
            longitude,
            latitude,
            radius_miles,
            release,
            connection=connection,
            files=files,
        )
        return (*features, apartment_areas)


def _source_error(error, subject):
    """Classify a failure without importing DuckDB or repeating provider text."""
    if isinstance(error, SourceError):
        return error
    if isinstance(error, ImportError):
        raise error
    names = {item.__name__ for item in type(error).__mro__}
    status = getattr(error, "status_code", getattr(error, "code", None))
    detail = type(error).__name__
    if names & {"HTTPException", "HTTPError"}:
        if isinstance(status, int) and status > 0:
            detail = f"HTTP {status}"
            missing = 300 <= status < 400 or status in {403, 404, 410}
        else:
            missing = False
        kind = "unavailable" if missing else "transient"
    elif "IOException" in names and "No files found" in str(error):
        kind, detail = "unavailable", "no files found"
    elif names & {
        "ConnectionException",
        "InterruptException",
        "IOException",
        "OSError",
        "OutOfMemoryException",
    }:
        kind = "transient"
    else:
        kind = "incompatible"
    return SourceError(kind, f"{subject}: {detail}")


class _RejectRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def _fetch_source_metadata(path, deadline, open_url=None):
    open_url = open_url or urllib.request.build_opener(_RejectRedirects).open
    request = urllib.request.Request(
        f"{OVERTURE_STAC_URL}/{path}",
        headers={"User-Agent": "Streetlight/1.0 (territory import)"},
    )
    body = bytearray()
    try:
        with open_url(request, timeout=SOURCE_REQUEST_SECONDS) as response:
            while chunk := response.read1(65536):
                body.extend(chunk)
                if len(body) > MAX_SOURCE_METADATA_BYTES:
                    raise SourceError("incompatible", f"{path}: metadata is too large")
                if time.monotonic() > deadline:
                    raise SourceError("transient", f"{path}: metadata timed out")
            if getattr(response, "length", None):
                raise SourceError("transient", f"{path}: metadata was truncated")
    except Exception as error:
        raise _source_error(error, path) from None
    try:
        payload = json.loads(body)
    except (ValueError, RecursionError):
        payload = None
    if not isinstance(payload, dict):
        raise SourceError("incompatible", f"{path}: metadata is not a JSON object")
    return payload


def _release_date(release):
    match = RELEASE_PATTERN.fullmatch(release)
    if not match:
        return None
    try:
        return date.fromisoformat(match[1])
    except ValueError:
        return None


def _published_releases(catalog):
    """Return supported release IDs, newest first; catalog links are never followed."""
    links = catalog.get("links")
    if not isinstance(links, list):
        raise SourceError("incompatible", "catalog.json: release links are missing")
    releases = set()
    for link in links:
        if not isinstance(link, dict) or link.get("rel") != "child":
            continue
        href = link.get("href")
        if not isinstance(href, str):
            continue
        # Overture publishes absolute links and documents relative ones.
        release = (
            href.removeprefix(f"{OVERTURE_STAC_URL}/")
            .removeprefix("./")
            .removesuffix("/catalog.json")
        )
        if href not in {
            f"{OVERTURE_STAC_URL}/{release}/catalog.json",
            f"./{release}/catalog.json",
        }:
            continue
        released = _release_date(release)
        if released is not None and released >= OLDEST_IMPORT_RELEASE_DATE:
            releases.add(release)
    if not releases:
        raise SourceError(
            "unavailable", "catalog.json: no supported releases are listed"
        )
    return sorted(
        releases,
        key=lambda release: (_release_date(release), int(release.split(".")[1])),
        reverse=True,
    )


def _release_source(release, metadata):
    if metadata.get("id") != release or metadata.get("release:version") != release:
        raise SourceError("incompatible", f"{release}: release metadata does not match")
    schema_version = metadata.get("schema:version")
    match = (
        SCHEMA_VERSION_PATTERN.fullmatch(schema_version)
        if isinstance(schema_version, str)
        else None
    )
    if not match:
        raise SourceError("incompatible", f"{release}: schema version is not 2.x")
    return OvertureSource(release, match[1])


def _check_dataset(connection, release, dataset):
    """Check consumed types, then decode one row with the production projection."""
    pattern = _dataset_path(release, dataset)
    path = connection.execute(f"SELECT min(file) FROM glob('{pattern}')").fetchone()[0]
    if path is None:
        raise SourceError("unavailable", f"{release} {dataset}: no files found")
    if not path.startswith(f"{OVERTURE_DATA_URL}/{release}/") or not re.fullmatch(
        r"[A-Za-z0-9:/._=-]+", path
    ):
        raise SourceError("incompatible", f"{release} {dataset}: unexpected file path")
    fields = CONSUMED_TYPES[dataset]
    described = connection.execute(
        f"DESCRIBE SELECT {', '.join(fields)} "
        f"FROM read_parquet('{path}', hive_partitioning = true)"
    ).fetchall()
    for (field, accepted), row in zip(fields.items(), described, strict=True):
        if row[1] not in accepted:
            raise SourceError(
                "incompatible", f"{release} {dataset}: {field} has an unsupported type"
            )
    world = (-180, -90, 180, 90)
    if dataset == LAND_USE_DATASET:
        # A valid land-use file may contain no explicit apartment areas.
        query_apartment_areas(connection, path, *world, limit=1)
    elif not query_bbox(connection, path, *world, limit=1):
        raise SourceError("incompatible", f"{release} {dataset}: no usable rows")


def _preflight_release(connection, release, deadline):
    cursors = [connection.cursor() for _ in CONSUMED_TYPES]

    finished = threading.Event()

    def enforce_deadline():
        # Repeat so an interrupt that lands between two queries is not lost.
        delay = max(0, deadline - time.monotonic())
        while not finished.wait(delay):
            for cursor in cursors:
                cursor.interrupt()
            delay = 1

    def check(cursor, dataset):
        try:
            _check_dataset(cursor, release, dataset)
        except Exception as error:
            return _source_error(error, f"{release} {dataset}")
        return None

    watcher = threading.Thread(target=enforce_deadline, daemon=True)
    watcher.start()
    try:
        with ThreadPoolExecutor(max_workers=len(cursors)) as checks:
            errors = [
                error
                for error in checks.map(check, cursors, CONSUMED_TYPES)
                if error is not None
            ]
    finally:
        finished.set()
        watcher.join()
        for cursor in cursors:
            cursor.close()
    # One definite incompatibility settles the release even if another check timed out.
    errors.sort(key=lambda error: error.kind == "transient")
    if errors:
        raise errors[0]


def select_source(*, open_url=None, connection=None):
    """Return the newest compatible source and the newer releases it skipped.

    Only incompatible or missing releases fall back. A transient failure stops the
    selection so a brief outage cannot silently choose older geography.
    """
    deadline = time.monotonic() + SOURCE_SELECTION_SECONDS
    releases = _published_releases(
        _fetch_source_metadata("catalog.json", deadline, open_url)
    )
    skipped = []
    try:
        with _overture_connection(connection) as connection:
            for release in releases[:MAX_RELEASE_CANDIDATES]:
                try:
                    source = _release_source(
                        release,
                        _fetch_source_metadata(
                            f"{release}/catalog.json", deadline, open_url
                        ),
                    )
                    _preflight_release(connection, release, deadline)
                except SourceError as error:
                    if error.kind == "transient":
                        raise
                    skipped.append(error)
                    print(
                        f"WARNING: skipped Overture {release} ({error.kind}): {error}",
                        file=sys.stderr,
                        flush=True,
                    )
                    continue
                print(
                    f"{SOURCE_PREFIX}{source.release}:{source.schema_version}",
                    file=sys.stderr,
                    flush=True,
                )
                return source, skipped
    except Exception as error:
        raise _source_error(error, "Overture query runtime") from None
    kinds = {error.kind for error in skipped}
    raise SourceError(
        "incompatible" if "incompatible" in kinds else "unavailable",
        f"none of the newest {len(skipped)} Overture releases can be imported",
    )


def report_source_error(error):
    print(f"Overture source failed ({error.kind}): {error}", file=sys.stderr)
    print(f"{ERROR_PREFIX}{error.kind}", file=sys.stderr, flush=True)


def check_source(select=select_source, today=None):
    """Print source health and return a process exit code."""
    try:
        with redirect_stdout(sys.stderr):
            source, skipped = select()
    except SourceError as error:
        report_source_error(error)
        print(f"AT RISK: no Overture release could be selected ({error.kind}).")
        return 1
    today = today or datetime.now(timezone.utc).date()
    released = _release_date(source.release)
    age = (today - released).days
    expires = released + timedelta(days=OVERTURE_RETENTION_DAYS)
    remaining = (expires - today).days
    print(f"Selected Overture {source.release} (schema {source.schema_version}).")
    print(
        f"Age: {age} days. Public retention ends around {expires.isoformat()} "
        + (f"({remaining} days left)." if remaining >= 0 else "(already passed).")
    )
    for error in skipped:
        print(f"WARNING: newer release {error.kind}: {error}")
    if skipped:
        print("WARNING: imports are using an older fallback release.")
    if age >= OVERTURE_RELEASE_WARNING_DAYS:
        print(
            f"WARNING: the selected release is at least "
            f"{OVERTURE_RELEASE_WARNING_DAYS} days old."
        )
    at_risk = bool(skipped) or age >= OVERTURE_RELEASE_WARNING_DAYS
    print("AT RISK" if at_risk else "OK")
    return 1 if at_risk else 0


def _is_area_geometry(geometry):
    """Accept only the closed, in-range 2D polygons that the TypeScript boundary does."""
    if not isinstance(geometry, dict):
        return False
    coordinates = geometry.get("coordinates")
    polygons = {"Polygon": [coordinates], "MultiPolygon": coordinates}.get(
        str(geometry.get("type"))
    )

    def is_position(point):
        return (
            isinstance(point, list)
            and len(point) == 2
            and all(type(value) in (int, float) for value in point)
            and -180 <= point[0] <= 180
            and -90 <= point[1] <= 90
        )

    return (
        isinstance(polygons, list)
        and bool(polygons)
        and all(
            isinstance(polygon, list)
            and bool(polygon)
            and all(
                isinstance(ring, list)
                and len(ring) >= 4
                and all(map(is_position, ring))
                and ring[0] == ring[-1]
                for ring in polygon
            )
            for polygon in polygons
        )
    )


def _fema_feature(feature):
    """Return a usable structure, or None for one that is incomplete or malformed."""
    if not isinstance(feature, dict):
        return None
    properties = feature.get("properties")
    geometry = feature.get("geometry")
    if not isinstance(properties, dict) or not _is_area_geometry(geometry):
        return None
    source_id = properties.get("BUILD_ID")
    if not isinstance(source_id, (str, int)) or not source_id or not str(source_id).strip():
        return None
    source = properties.get("SOURCE")
    return {
        "id": str(source_id),
        "geometry": {"type": geometry["type"], "coordinates": geometry["coordinates"]},
        "properties": {
            **properties,
            "SOURCE": source if isinstance(source, str) else None,
        },
    }


def download_fema_features(
    longitude: float,
    latitude: float,
    radius_miles: float,
    open_url=urllib.request.urlopen,
):
    west, south, east, north = enclosing_bbox(longitude, latitude, radius_miles)
    result = []
    offset = 0
    while True:
        query = urllib.parse.urlencode(
            {
                "where": "1=1",
                "geometry": f"{west},{south},{east},{north}",
                "geometryType": "esriGeometryEnvelope",
                "inSR": "4326",
                "outSR": "4326",
                "spatialRel": "esriSpatialRelIntersects",
                "outFields": (
                    "BUILD_ID,PRIM_OCC,OUTBLDG,SOURCE,PROD_DATE,IMAGE_DATE"
                ),
                "returnGeometry": "true",
                "resultOffset": str(offset),
                "resultRecordCount": str(FEMA_PAGE_SIZE),
                "geometryPrecision": "7",
                "f": "geojson",
            }
        )
        request = urllib.request.Request(
            f"{FEMA_STRUCTURES_URL}?{query}",
            headers={"User-Agent": "Streetlight/1.0 (territory import)"},
        )
        with open_url(request, timeout=30) as response:
            payload = json.loads(response.read())
        page = payload.get("features") if isinstance(payload, dict) else None
        if not isinstance(page, list) or payload.get("error"):
            raise ValueError("FEMA USA Structures returned an unusable response")
        result.extend(item for item in map(_fema_feature, page) if item is not None)
        if len(page) < FEMA_PAGE_SIZE:
            return result
        offset += FEMA_PAGE_SIZE


def _finite_float(value):
    number = float(value)
    if not math.isfinite(number):
        raise argparse.ArgumentTypeError("must be finite")
    return number


def _positive_float(value):
    number = _finite_float(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("must be positive")
    return number


def main(
    argv=None,
    download=download_overture_features,
    download_fema=download_fema_features,
    select=select_source,
):
    parser = argparse.ArgumentParser()
    parser.add_argument("--longitude", type=_finite_float)
    parser.add_argument("--latitude", type=_finite_float)
    parser.add_argument("--radius-miles", type=_positive_float)
    parser.add_argument(
        "--check-source",
        action="store_true",
        help="check the live Overture source without importing a territory",
    )
    args = parser.parse_args(argv)
    territory = (args.longitude, args.latitude, args.radius_miles)
    if args.check_source:
        if any(value is not None for value in territory):
            parser.error("--check-source does not accept a territory")
        return check_source(select)
    if any(value is None for value in territory):
        parser.error("--longitude, --latitude, and --radius-miles are required")
    if not -180 <= args.longitude <= 180 or not -90 <= args.latitude <= 90:
        parser.error("coordinates are out of range")

    with redirect_stdout(sys.stderr):
        _report_stage("downloading_streets")
        try:
            source, _ = select()
        except SourceError as error:
            report_source_error(error)
            return 1
        with ThreadPoolExecutor(max_workers=1) as downloads:
            fema_download = downloads.submit(
                download_fema,
                args.longitude,
                args.latitude,
                args.radius_miles,
            )
            try:
                roads, addresses, buildings, apartment_areas = download(
                    *territory, source.release
                )
            except Exception as error:
                report_source_error(_source_error(error, f"{source.release} download"))
                return 1
            try:
                fema_buildings = fema_download.result()
            except Exception as error:
                # FEMA is optional, so no failure of its service may stop the import.
                print(
                    _source_error(error, "FEMA USA Structures unavailable"),
                    file=sys.stderr,
                )
                fema_buildings = []
        _report_stage("matching")
        map_buildings = select_map_buildings(
            addresses,
            buildings,
            fema_buildings,
            roads,
        )
        normalized = NormalizedImportResult.from_sources(
            roads,
            addresses,
            buildings,
            apartment_areas,
        )
        _report_stage("preparing")
    print(
        json.dumps(
            normalized.process_payload(
                source=source,
                center=(args.longitude, args.latitude),
                radius_miles=args.radius_miles,
                completed_at=datetime.now(timezone.utc),
                building_mode=(
                    "overture_fema" if fema_buildings else "overture_only"
                ),
                map_buildings=map_buildings,
            ),
            separators=(",", ":"),
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
