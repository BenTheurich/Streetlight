import json
import re
import sys
from contextlib import redirect_stderr, redirect_stdout
from datetime import date, datetime, timezone
from http.client import IncompleteRead
from io import BytesIO, StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from unittest import TestCase
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlparse

from . import overture_import as importer_module
from . import run_benchmark as benchmark_module
from .overture_import import (
    NormalizedImportResult,
    OvertureSource,
    SourceError,
    SpatialIndex,
    canonical_street_name,
    download_apartment_areas,
    download_fema_features,
    download_features,
    enclosing_bbox,
    main,
    select_map_buildings,
    select_source,
)


TEST_SOURCE = OvertureSource("2026-10-21.0", "2.0.0")
TEST_RELEASE = TEST_SOURCE.release


def select_test_source():
    return TEST_SOURCE, []


def road(
    source_id,
    road_class,
    name,
    coordinates,
    geometry_type="LineString",
    connectors=None,
):
    feature = {
        "id": source_id,
        "properties": {"class": road_class, "names": {"primary": name}},
        "geometry": {"type": geometry_type, "coordinates": coordinates},
    }
    if connectors is not None:
        feature["properties"]["connectors"] = connectors
    return feature


def address(
    street,
    longitude,
    latitude,
    number=None,
    postal_city=None,
    postcode=None,
    address_levels=None,
    unit=None,
    source_id=None,
):
    feature = {
        "properties": {
            "street": street,
            "number": number,
            "postal_city": postal_city,
            "postcode": postcode,
            "address_levels": address_levels or [],
            "unit": unit,
        },
        "geometry": {"type": "Point", "coordinates": [longitude, latitude]},
    }
    if source_id is not None:
        feature["id"] = source_id
    return feature


def building(
    source_id,
    building_class,
    coordinates,
    height=None,
    num_floors=None,
):
    return {
        "id": source_id,
        "properties": {
            "class": building_class,
            "subtype": "building",
            "height": height,
            "num_floors": num_floors,
        },
        "geometry": {"type": "Polygon", "coordinates": [coordinates]},
    }


def apartment_area(source_id, coordinates, name=None, address_value=None):
    tags = [{"key": "residential", "value": "apartments"}]
    if address_value:
        tags.append({"key": "addr:full", "value": address_value})
    return {
        "id": source_id,
        "properties": {
            "names": {"primary": name} if name else None,
            "source_tags": tags,
        },
        "geometry": {"type": "Polygon", "coordinates": [coordinates]},
    }


def box(center_x_meters, center_y_meters, width_meters=10, height_meters=10):
    half_width = width_meters / 2 / 111_320
    half_height = height_meters / 2 / 111_320
    center_x = center_x_meters / 111_320
    center_y = center_y_meters / 111_320
    return [
        [center_x - half_width, center_y - half_height],
        [center_x + half_width, center_y - half_height],
        [center_x + half_width, center_y + half_height],
        [center_x - half_width, center_y + half_height],
        [center_x - half_width, center_y - half_height],
    ]


def fema_building(source_id, coordinates):
    return {
        "id": source_id,
        "geometry": {"type": "Polygon", "coordinates": [coordinates]},
        "properties": {
            "PRIM_OCC": "Single Family Dwelling",
            "OUTBLDG": None,
            "SOURCE": "FEMA",
            "PROD_DATE": None,
            "IMAGE_DATE": None,
        },
    }


def normalized_result(roads, addresses, buildings=None, apartment_areas=None):
    return NormalizedImportResult.from_sources(
        roads,
        addresses,
        buildings,
        apartment_areas,
    )


def normalize_features(roads, addresses, buildings=None, apartment_areas=None):
    return normalized_result(
        roads,
        addresses,
        buildings,
        apartment_areas,
    ).process_payload(
        source=TEST_SOURCE,
        center=(0, 0),
        radius_miles=1,
        completed_at=datetime(2026, 1, 1, tzinfo=timezone.utc),
        building_mode="overture_only",
        map_buildings=[],
    )


def import_process_contract_sources():
    roads = [
        road(
            "road-1",
            "residential",
            "Sample Road",
            [[0, 0], [0.004, 0]],
        )
    ]
    addresses = [
        address("Sample Road", 0.0003, 0.0001, number="10", unit="1"),
        address("Sample Road", 0.0003, 0.0001, number="10", unit="2"),
        address("Sample Road", 0.0010, 0.0001, number="20", unit="1"),
        *[
            address(
                "Sample Road",
                70 / 111_320,
                30 / 111_320,
                number="15",
                unit=str(unit),
            )
            for unit in range(1, 6)
        ],
        address(
            "Sample Road",
            300 / 111_320,
            10 / 111_320,
            number="30",
            postal_city="Sample City",
            postcode="12345",
            source_id="home-address",
        ),
        address("Sample Road", 380 / 111_320, 10 / 111_320),
    ]
    buildings = [
        building("apartment-a", "apartments", box(30, 10, 20, 20)),
        building("apartment-b", "apartments", box(110, 10, 20, 20)),
        building("house-building", "house", box(220, 10, 20, 20)),
    ]
    apartment_areas = [
        apartment_area(
            "sample-apartments",
            box(70, 10, 180, 80),
            name="Sample Apartments",
            address_value="10 Sample Road",
        )
    ]
    fema = [fema_building("fema-home", box(300, 10, 20, 20))]
    return roads, addresses, buildings, apartment_areas, fema


class NormalizeFeaturesTest(TestCase):
    def test_process_payload_matches_the_shared_contract_fixture(self):
        roads, addresses, buildings, apartment_areas, fema = (
            import_process_contract_sources()
        )
        result = NormalizedImportResult.from_sources(
            roads,
            addresses,
            buildings,
            apartment_areas,
        )
        payload = result.process_payload(
            source=TEST_SOURCE,
            center=(-117.1274, 33.5107),
            radius_miles=1,
            completed_at=datetime(2026, 8, 25, 12, 0, tzinfo=timezone.utc),
            building_mode="overture_fema",
            map_buildings=select_map_buildings(
                addresses,
                buildings,
                fema,
                roads,
            ),
        )
        fixture = json.loads(
            Path(__file__)
            .with_name("fixtures")
            .joinpath("import-process-contract-v12.json")
            .read_text(encoding="utf-8")
        )

        apartment_members = [
            member
            for site in payload["apartmentSites"]
            for member in site["members"]
        ]
        self.assertTrue(
            any(
                member["apartmentBuilding"] is False and member["geometry"] is None
                for member in apartment_members
            )
        )
        self.assertTrue(
            any(
                item["number"] is None
                and item["locality"] is None
                and item["postcode"] is None
                for segment in payload["segments"]
                for item in segment["addresses"]
            )
        )
        self.assertEqual(payload, fixture)

    def test_apartment_land_use_proposes_one_site(self):
        roads = [road("road-1", "residential", "Sample Road", [[0, 0], [0.002, 0]])]
        addresses = [
            address("Sample Road", 0.0003, 0.0001, number="10", unit="1"),
            address("Sample Road", 0.0003, 0.0001, number="10", unit="2"),
            address("Sample Road", 0.0010, 0.0001, number="20", unit="1"),
        ]
        buildings = [
            building("apartment-a", "apartments", box(30, 10, 20, 20)),
            building("apartment-b", "apartments", box(110, 10, 20, 20)),
        ]
        area = apartment_area(
            "sample-apartments",
            box(70, 10, 180, 80),
            name="Sample Apartments",
            address_value="10 Sample Road",
        )

        result = normalize_features(roads, addresses, buildings, [area])

        self.assertEqual(len(result["apartmentSites"]), 1)
        site = result["apartmentSites"][0]
        self.assertEqual(site["id"], "overture-apartment-area:sample-apartments")
        self.assertEqual(site["name"], "Sample Apartments")
        self.assertEqual(site["address"], "10 Sample Road")
        self.assertEqual(site["groupingKind"], "source_boundary")
        self.assertEqual(site["boundary"], area["geometry"])
        self.assertEqual(
            [member["sourceId"] for member in site["members"]],
            ["apartment-a", "apartment-b"],
        )
        self.assertNotIn("estimatedTracts", site)
        self.assertTrue(all("estimatedTracts" not in member for member in site["members"]))

    def test_ungrouped_apartment_evidence_stays_separate(self):
        roads = [road("road-1", "residential", "Sample Road", [[0, 0], [0.003, 0]])]
        addresses = [
            *[
                address("Sample Road", 0.0025, 0.0001, number="30", unit=str(unit))
                for unit in range(1, 6)
            ],
        ]
        buildings = [
            building("inside", "apartments", box(20, 10, 20, 20)),
            building("outside", "apartments", box(180, 10, 20, 20)),
        ]
        area = apartment_area("bounded", box(20, 10, 80, 60))

        result = normalize_features(roads, addresses, buildings, [area])

        self.assertEqual(
            [(site["groupingKind"], [member["sourceId"] for member in site["members"]]) for site in result["apartmentSites"]],
            [
                ("source_boundary", ["inside"]),
                ("ungrouped", ["outside"]),
                ("ungrouped", ["sample-rd|30|"]),
            ],
        )
        address_member = result["apartmentSites"][2]["members"][0]
        self.assertFalse(address_member["apartmentBuilding"])
        self.assertEqual(address_member["distinctUnits"], 5)
        self.assertIsNone(address_member["geometry"])

    def test_spatial_index_finds_stable_candidates_across_cell_edges(self):
        meters = lambda value: value / 111_320
        features = [
            {"id": "left", "bbox": [meters(44), -0.001, meters(46), 0.001]},
            {"id": "right", "bbox": [meters(53), -0.001, meters(55), 0.001]},
            {"id": "distant", "bbox": [meters(99), -0.001, meters(101), 0.001]},
        ]

        index = SpatialIndex(
            list(reversed(features)),
            lambda item: item["bbox"],
            cell_meters=50,
        )

        self.assertEqual(
            [item["id"] for item in index.nearby([meters(50), 0], 10)],
            ["left", "right"],
        )

    def test_spatial_index_queries_bounds_with_padding(self):
        meters = lambda value: value / 111_320
        features = [
            {"id": "inside", "bbox": [meters(40), -0.001, meters(42), 0.001]},
            {"id": "edge", "bbox": [meters(53), -0.001, meters(55), 0.001]},
            {"id": "outside", "bbox": [meters(80), -0.001, meters(82), 0.001]},
        ]
        index = SpatialIndex(features, lambda item: item["bbox"], cell_meters=50)

        self.assertEqual(
            [
                item["id"]
                for item in index.intersecting(
                    [meters(43), -0.0001, meters(50), 0.0001],
                    padding_meters=5,
                )
            ],
            ["edge", "inside"],
        )

    def test_separates_apartment_buildings_and_five_unit_premises_from_street_counts(self):
        roads = [
            road("road-1", "residential", "Sample Road", [[0, 0], [0.001, 0]])
        ]
        addresses = [
            *[
                address(
                    "Sample Road",
                    0.0002,
                    0.00005,
                    number="10",
                    postal_city="Example",
                    postcode="12345",
                    unit=str(unit),
                )
                for unit in range(1, 3)
            ],
            *[
                address(
                    "Sample Road",
                    0.0007,
                    0.00005,
                    number="20",
                    postal_city="Example",
                    postcode="12345",
                    unit=str(unit),
                )
                for unit in range(1, 6)
            ],
            *[
                address(
                    "Sample Road",
                    0.0009,
                    0.00005,
                    number="30",
                    postal_city="Example",
                    postcode="12345",
                    unit=str(unit),
                )
                for unit in range(1, 5)
            ],
        ]
        buildings = [
            building(
                "apartment-building",
                "apartments",
                [
                    [0.0001, 0],
                    [0.0003, 0],
                    [0.0003, 0.0001],
                    [0.0001, 0.0001],
                    [0.0001, 0],
                ],
            )
        ]

        result = normalize_features(roads, addresses, buildings)

        self.assertEqual(result["segments"][0]["estimatedHomes"], 1)
        self.assertEqual(
            result["apartmentSites"],
            [
                {
                    "id": "overture-apartment-building:apartment-building",
                    "sourceId": "apartment-building",
                    "name": None,
                    "address": "10 Sample Road, Example, 12345",
                    "position": [0.0002, 0.00005],
                    "boundary": None,
                    "groupingKind": "ungrouped",
                    "members": [
                        {
                            "id": "overture-apartment-building:apartment-building",
                            "sourceId": "apartment-building",
                            "address": "10 Sample Road, Example, 12345",
                            "position": [0.0002, 0.00005],
                            "geometry": buildings[0]["geometry"],
                            "apartmentBuilding": True,
                            "distinctUnits": 2,
                        }
                    ],
                },
                {
                    "id": "overture-apartment-address:sample-rd|20|12345",
                    "sourceId": "sample-rd|20|12345",
                    "name": None,
                    "address": "20 Sample Road, Example, 12345",
                    "position": [0.0007, 0.00005],
                    "boundary": None,
                    "groupingKind": "ungrouped",
                    "members": [
                        {
                            "id": "overture-apartment-address:sample-rd|20|12345",
                            "sourceId": "sample-rd|20|12345",
                            "address": "20 Sample Road, Example, 12345",
                            "position": [0.0007, 0.00005],
                            "geometry": None,
                            "apartmentBuilding": False,
                            "distinctUnits": 5,
                        }
                    ],
                },
            ],
        )

    def test_address_only_apartment_requires_a_numbered_street_address(self):
        result = normalize_features(
            [road("road-1", "residential", "Sample Road", [[0, 0], [0.001, 0]])],
            [
                address(
                    "Sample Road",
                    0.0005,
                    0.00005,
                    number=None,
                    postcode="12345",
                    unit=str(unit),
                )
                for unit in range(1, 6)
            ],
        )

        self.assertEqual(result["apartmentSites"], [])

    def test_apartment_building_without_units_does_not_invent_a_tract_quantity(self):
        result = normalize_features(
            [road("road-1", "residential", "Sample Road", [[0, 0], [0.001, 0]])],
            [
                address(
                    "Sample Road",
                    0.00015,
                    0.00015,
                    number="10",
                    postcode="12345",
                )
            ],
            [
                building(
                    "apartment-building",
                    "apartments",
                    [
                        [0, 0],
                        [0.0003, 0],
                        [0.0003, 0.0003],
                        [0, 0.0003],
                        [0, 0],
                    ],
                    num_floors=2,
                )
            ],
        )

        site = result["apartmentSites"][0]
        self.assertNotIn("estimatedTracts", site)
        self.assertNotIn("estimatedTracts", site["members"][0])
        self.assertEqual(site["members"][0]["distinctUnits"], 0)

    def test_canonical_names_ignore_case_punctuation_and_suffix_spelling(self):
        self.assertEqual(canonical_street_name("Jons Place"), "jons pl")
        self.assertEqual(canonical_street_name("JONS PL."), "jons pl")

    def test_preserves_assigned_address_components_without_units(self):
        roads = [
            road(
                "road-1",
                "residential",
                "Sample Road",
                [[0, 0], [0.001, 0]],
            )
        ]
        addresses = [
            address(
                "Sample Road",
                0.00025,
                0.00005,
                number="10",
                postal_city="Temecula",
                postcode="92591",
                address_levels=[
                    {"value": "California"},
                    {"value": "Temecula"},
                ],
            ),
            address(
                "Sample Road",
                0.00075,
                0.00005,
                address_levels=[
                    {"value": "California"},
                    {"value": "Murrieta"},
                ],
            ),
        ]

        segment = normalize_features(roads, addresses)["segments"][0]

        self.assertEqual(segment["estimatedHomes"], 2)
        self.assertEqual(
            segment["addresses"],
            [
                {
                    "number": "10",
                    "street": "Sample Road",
                    "locality": "Temecula",
                    "postcode": "92591",
                    "position": [0.00025, 0.00005],
                },
                {
                    "number": None,
                    "street": "Sample Road",
                    "locality": "Murrieta",
                    "postcode": None,
                    "position": [0.00075, 0.00005],
                },
            ],
        )

    def test_retains_uncertain_overture_roads_as_hidden_candidates(self):
        roads = [
            road("residential", "residential", "Home Road", [[0, 0], [0.001, 0]]),
            road("service", "service", "Access Road", [[0, 0.001], [0.001, 0.001]]),
            road("motorway", "motorway", "Freeway", [[0, 0.002], [0.001, 0.002]]),
        ]

        result = normalize_features(roads, [])["segments"]

        self.assertEqual(
            [
                (segment["sourceSegmentId"], segment.get("activationKind"))
                for segment in result
            ],
            [
                ("service", "hidden"),
                ("motorway", "hidden"),
                ("residential", "automatic"),
            ],
        )

    def test_groups_connected_named_source_roads_without_joining_disconnected_namesakes(self):
        roads = [
            road("west", "residential", "Shared Road", [[0, 0], [0.001, 0]]),
            road("east", "residential", "Shared Rd", [[0.001, 0], [0.002, 0]]),
            road("separate", "residential", "Shared Road", [[0.01, 0], [0.011, 0]]),
        ]

        result = normalize_features(roads, [])["segments"]
        groups = {
            segment["sourceSegmentId"]: segment.get("roadGroupId")
            for segment in result
        }

        self.assertIsNotNone(groups["west"])
        self.assertEqual(groups["west"], groups["east"])
        self.assertNotEqual(groups["west"], groups["separate"])

    def test_unnamed_groups_continue_only_through_unbranched_unnamed_connections(self):
        roads = [
            road("chain-a", "service", None, [[0, 0], [0.001, 0]]),
            road("chain-b", "service", None, [[0.001, 0], [0.002, 0]]),
            road("branch-a", "service", None, [[0.01, 0], [0.011, 0]]),
            road("branch-b", "service", None, [[0.011, 0], [0.012, 0]]),
            road("branch-c", "service", None, [[0.011, 0], [0.011, 0.001]]),
            road("named-stop", "residential", "Named Road", [[0.02, 0], [0.021, 0]]),
            road("stop-a", "service", None, [[0.019, 0], [0.02, 0]]),
            road("stop-b", "service", None, [[0.02, 0], [0.02, 0.001]]),
        ]

        result = normalize_features(roads, [])["segments"]
        groups = {
            segment["sourceSegmentId"]: segment["roadGroupId"]
            for segment in result
        }

        self.assertEqual(groups["chain-a"], groups["chain-b"])
        self.assertEqual(
            len({groups["branch-a"], groups["branch-b"], groups["branch-c"]}),
            3,
        )
        self.assertNotEqual(groups["stop-a"], groups["stop-b"])

    def test_retains_roads_without_a_name_as_hidden_candidates(self):
        missing = road("missing", "residential", "ignored", [[0, 0], [0.001, 0]])
        del missing["properties"]["names"]
        roads = [
            missing,
            road("null", "residential", None, [[0, 0.001], [0.001, 0.001]]),
            road("blank", "residential", " -- ", [[0, 0.002], [0.001, 0.002]]),
            road("named", "residential", "Named Road", [[0, 0.003], [0.001, 0.003]]),
        ]

        result = normalize_features(roads, [])["segments"]

        self.assertEqual(
            {
                item["sourceSegmentId"]: (item["streetName"], item["activationKind"])
                for item in result
            },
            {
                "blank": ("Unnamed road", "hidden"),
                "missing": ("Unnamed road", "hidden"),
                "named": ("Named Road", "automatic"),
                "null": ("Unnamed road", "hidden"),
            },
        )

    def test_keeps_residential_without_addresses_and_tertiary_only_with_an_address(self):
        roads = [
            road("r1", "residential", "Quiet Lane", [[0, 0], [0.001, 0]]),
            road(
                "r2",
                "tertiary",
                "Calle Medusa",
                [[0, 0.001], [0.001, 0.001]],
            ),
            road(
                "r3",
                "tertiary",
                "Empty Avenue",
                [[0, 0.002], [0.001, 0.002]],
            ),
            road(
                "r4",
                "service",
                "Loading Road",
                [[0, 0.003], [0.001, 0.003]],
            ),
        ]
        addresses = [address("Calle Medusa", 0.0005, 0.00105)]

        result = normalize_features(roads, addresses)["segments"]

        self.assertEqual(
            [(item["streetName"], item["activationKind"]) for item in result],
            [
                ("Calle Medusa", "automatic"),
                ("Empty Avenue", "hidden"),
                ("Loading Road", "hidden"),
                ("Quiet Lane", "automatic"),
            ],
        )
        self.assertEqual(result[0]["estimatedHomes"], 1)

    def test_address_backed_filter_includes_every_approved_major_road_class(self):
        roads = [
            road(
                road_class,
                road_class,
                f"{road_class.title()} Road",
                [[0, index * 0.001], [0.001, index * 0.001]],
            )
            for index, road_class in enumerate(
                ["primary", "secondary", "unclassified", "motorway"]
            )
        ]
        addresses = [
            address(f"{road_class.title()} Rd", 0.0005, index * 0.00105)
            for index, road_class in enumerate(
                ["primary", "secondary", "unclassified", "motorway"]
            )
        ]

        result = normalize_features(roads, addresses)["segments"]

        self.assertEqual(
            [(item["roadClass"], item["activationKind"]) for item in result],
            [
                ("motorway", "hidden"),
                ("primary", "automatic"),
                ("secondary", "automatic"),
                ("unclassified", "automatic"),
            ],
        )

    def test_assigns_each_address_once_to_nearest_same_canonical_street(self):
        roads = [
            road("r1", "residential", "Jons Place", [[0, 0], [0.001, 0]]),
            road(
                "r2",
                "residential",
                "JONS PL.",
                [[0, 0.0002], [0.001, 0.0002]],
            ),
            road(
                "r3",
                "residential",
                "Other Street",
                [[0, 0.00017], [0.001, 0.00017]],
            ),
        ]
        addresses = [address("Jons Pl", 0.0005, 0.00017)]

        result = normalize_features(roads, addresses)["segments"]

        self.assertEqual(
            [(item["id"], item["estimatedHomes"]) for item in result],
            [
                ("overture:r1:0", 0),
                ("overture:r2:0", 1),
                ("overture:r3:0", 0),
            ],
        )

    def test_assigns_name_mismatch_to_clearly_nearest_residential_road(self):
        roads = [
            road("near", "residential", "Oak View Drive", [[0, 0], [0.001, 0]]),
            road(
                "far",
                "residential",
                "Cedar Ridge Lane",
                [[0, 0.0003], [0.001, 0.0003]],
            ),
        ]
        addresses = [address("Incorrect Source Name", 0.0005, 0.00005)]

        result = normalize_features(roads, addresses)

        self.assertEqual(
            [
                (item["sourceSegmentId"], item["estimatedHomes"])
                for item in result["segments"]
            ],
            [("far", 0), ("near", 1)],
        )
        self.assertEqual(result["quality"]["spatiallyAssignedAddresses"], 1)
        self.assertEqual(result["quality"]["unmatchedAddresses"], 0)

    def test_replaces_an_unsupported_source_name_with_consistent_assigned_addresses(self):
        roads = [
            road("titan", "residential", "Titan Drive", [[0, 0], [0.001, 0]]),
            road("cedar", "residential", "Cedar Lane", [[0, 0.0006], [0.001, 0.0006]]),
        ]
        addresses = [
            address("North Titan Dr", longitude, 0.0005, number=str(index))
            for index, longitude in enumerate([0.0002, 0.0005, 0.0008], start=1)
        ]

        result = normalize_features(roads, addresses)

        self.assertEqual(
            [
                (segment["sourceSegmentId"], segment["streetName"], segment["estimatedHomes"])
                for segment in result["segments"]
            ],
            [
                ("cedar", "Cedar Lane", 0),
                ("titan", "North Titan Drive", 3),
            ],
        )
        self.assertEqual(result["quality"]["assignedAddresses"], 3)
        self.assertEqual(result["quality"]["inferredRoads"], 1)

    def test_leaves_spatial_match_unassigned_between_parallel_roads(self):
        roads = [
            road("north", "residential", "North Road", [[0, 0], [0.001, 0]]),
            road(
                "south",
                "residential",
                "South Road",
                [[0, 0.00018], [0.001, 0.00018]],
            ),
        ]
        addresses = [address("Missing Source Road", 0.0005, 0.00009)]

        result = normalize_features(roads, addresses)

        self.assertEqual(
            [item["estimatedHomes"] for item in result["segments"]],
            [0, 0],
        )
        self.assertEqual(result["quality"]["spatiallyAssignedAddresses"], 0)
        self.assertEqual(result["quality"]["unmatchedAddresses"], 1)

    def test_address_group_resolves_an_unnamed_road_beside_a_named_road(self):
        roads = [
            road("unnamed", "unclassified", None, [[0, 0], [0.001, 0]]),
            road("cedar", "residential", "Cedar Lane", [[0, 0.0001], [0.001, 0.0001]]),
        ]
        addresses = [
            address("Group Lane", longitude, 0.00005, number=str(index))
            for index, longitude in enumerate([0.0002, 0.0005, 0.0008], start=1)
        ]

        result = normalize_features(roads, addresses)

        self.assertEqual(
            [
                (segment["sourceSegmentId"], segment["streetName"], segment["estimatedHomes"])
                for segment in result["segments"]
            ],
            [
                ("cedar", "Cedar Lane", 0),
                ("unnamed", "Group Lane", 3),
            ],
        )
        self.assertEqual(result["quality"]["unmatchedAddresses"], 0)

    def test_direction_conflict_prefers_a_nearby_unnamed_road(self):
        roads = [
            road("unnamed", "unclassified", None, [[0, 0], [0.001, 0]]),
            road(
                "west-state",
                "residential",
                "West State Street",
                [[0, 0.0001], [0.001, 0.0001]],
            ),
        ]
        addresses = [
            address("North State St", longitude, 0.00008, number=str(index))
            for index, longitude in enumerate([0.0002, 0.0005, 0.0008], start=1)
        ]

        result = normalize_features(roads, addresses)

        self.assertEqual(
            [
                (segment["sourceSegmentId"], segment["streetName"], segment["estimatedHomes"])
                for segment in result["segments"]
            ],
            [
                ("unnamed", "North State Street", 3),
                ("west-state", "West State Street", 0),
            ],
        )

    def test_address_group_does_not_name_perpendicular_road_geometry(self):
        roads = [
            road("vertical", "unclassified", None, [[0.0005, 0], [0.0005, 0.001]]),
            road("cedar", "residential", "Cedar Lane", [[0, 0.0001], [0.001, 0.0001]]),
        ]
        addresses = [
            address("Group Lane", longitude, 0.00005, number=str(index))
            for index, longitude in enumerate([0.0002, 0.0005, 0.0008], start=1)
        ]

        result = normalize_features(roads, addresses)

        self.assertEqual(
            [segment["estimatedHomes"] for segment in result["segments"]],
            [0, 0],
        )
        self.assertEqual(result["quality"]["unmatchedAddresses"], 3)

    def test_same_named_distant_address_clusters_match_separate_roads(self):
        roads = [
            road("south", "unclassified", None, [[0, 0], [0.001, 0]]),
            road("north", "unclassified", None, [[0, 0.005], [0.001, 0.005]]),
        ]
        addresses = [
            address("Shared Lane", longitude, latitude + 0.00005, number=str(group * 3 + index))
            for group, latitude in enumerate([0, 0.005])
            for index, longitude in enumerate([0.0002, 0.0005, 0.0008], start=1)
        ]

        result = normalize_features(roads, addresses)

        self.assertEqual(
            [
                (segment["sourceSegmentId"], segment["streetName"], segment["estimatedHomes"])
                for segment in result["segments"]
            ],
            [
                ("north", "Shared Lane", 3),
                ("south", "Shared Lane", 3),
            ],
        )
        self.assertEqual(result["quality"]["unmatchedAddresses"], 0)

    def test_counts_only_unaddressed_high_confidence_residential_buildings(self):
        roads = [
            road("homes", "residential", "Home Road", [[0, 0], [0.001, 0]])
        ]
        addresses = [address("Home Road", 0.0002, 0.00004, number="10")]
        buildings = [
            building(
                "addressed",
                "house",
                [
                    [0.00015, 0.00002],
                    [0.00025, 0.00002],
                    [0.00025, 0.00008],
                    [0.00015, 0.00008],
                    [0.00015, 0.00002],
                ],
            ),
            building(
                "fallback",
                "detached",
                [
                    [0.00065, 0.00002],
                    [0.00075, 0.00002],
                    [0.00075, 0.00008],
                    [0.00065, 0.00008],
                    [0.00065, 0.00002],
                ],
            ),
            building(
                "garage",
                "garage",
                [
                    [0.00082, 0.00002],
                    [0.00088, 0.00002],
                    [0.00088, 0.00007],
                    [0.00082, 0.00007],
                    [0.00082, 0.00002],
                ],
            ),
            # Schema v2 adds shelters; they are not evidence of another home.
            building("shelter", "shelter", box(50, 10)),
        ]

        result = normalize_features(roads, addresses, buildings)

        self.assertEqual(result["segments"][0]["estimatedHomes"], 2)
        self.assertEqual(len(result["segments"][0]["addresses"]), 1)
        self.assertEqual(result["quality"]["totalResidentialBuildings"], 2)
        self.assertEqual(result["quality"]["fallbackBuildings"], 1)
        self.assertEqual(result["quality"]["unmatchedResidentialBuildings"], 0)

    def test_duplicate_source_address_contributes_one_home(self):
        roads = [
            road("homes", "residential", "Home Road", [[0, 0], [0.001, 0]])
        ]
        duplicates = [
            address("Home Road", 0.0002, 0.00004, number="10"),
            address("Home Rd", 0.00021, 0.00004, number="10"),
        ]

        result = normalize_features(roads, duplicates)

        self.assertEqual(result["segments"][0]["estimatedHomes"], 1)
        self.assertEqual(result["quality"]["totalAddresses"], 1)
        self.assertEqual(result["quality"]["assignedAddresses"], 1)

    def test_duplicate_residential_building_contributes_one_fallback_home(self):
        roads = [
            road("homes", "residential", "Home Road", [[0, 0], [0.001, 0]])
        ]
        duplicate = building(
            "home-1",
            "house",
            [
                [0.00018, 0.00002],
                [0.00022, 0.00002],
                [0.00022, 0.00006],
                [0.00018, 0.00006],
                [0.00018, 0.00002],
            ],
        )

        result = normalize_features(roads, [], [duplicate, duplicate])

        self.assertEqual(result["segments"][0]["estimatedHomes"], 1)
        self.assertEqual(result["quality"]["totalResidentialBuildings"], 1)
        self.assertEqual(result["quality"]["fallbackBuildings"], 1)

    def test_flags_material_address_and_building_count_disagreement(self):
        roads = [
            road("homes", "residential", "Home Road", [[0, 0], [0.001, 0]])
        ]
        addresses = [
            address("Home Road", 0.0001 + index * 0.00004, 0.00004, number=str(index))
            for index in range(20)
        ]
        buildings = [
            building(
                "only-building",
                "house",
                [
                    [0.00008, 0.00002],
                    [0.00012, 0.00002],
                    [0.00012, 0.00008],
                    [0.00008, 0.00008],
                    [0.00008, 0.00002],
                ],
            )
        ]

        result = normalize_features(roads, addresses, buildings)

        self.assertEqual(result["quality"]["buildingAddressDisagreements"], 1)
        self.assertIn(
            "1 road group has materially different address and residential-building counts.",
            result["quality"]["warnings"],
        )

    def test_ineligible_same_named_road_cannot_consume_an_address(self):
        roads = [
            road("eligible", "tertiary", "Shared Road", [[0, 0], [0.001, 0]]),
            road(
                "service",
                "service",
                "Shared Road",
                [[0, 0.0001], [0.001, 0.0001]],
            ),
        ]
        addresses = [address("Shared Rd", 0.0005, 0.0001)]

        result = normalize_features(roads, addresses)["segments"]

        self.assertEqual(
            [
                (
                    item["sourceSegmentId"],
                    item["estimatedHomes"],
                    item["activationKind"],
                )
                for item in result
            ],
            [("eligible", 1, "automatic"), ("service", 0, "hidden")],
        )

    def test_rejects_same_street_addresses_beyond_forty_meters(self):
        roads = [
            road("near", "tertiary", "Near Road", [[0, 0], [0.001, 0]]),
            road("far", "tertiary", "Far Road", [[0, 0.001], [0.001, 0.001]]),
        ]
        addresses = [
            address("Near Rd", 0.0005, 0.00035),
            address("Far Rd", 0.0005, 0.00137),
        ]

        result = normalize_features(roads, addresses)["segments"]

        self.assertEqual(
            [
                (
                    item["sourceSegmentId"],
                    item["estimatedHomes"],
                    item["activationKind"],
                )
                for item in result
            ],
            [("far", 0, "hidden"), ("near", 1, "automatic")],
        )

    def test_splits_at_turns_of_at_least_eighty_five_degrees(self):
        roads = [
            road(
                "turn",
                "residential",
                "Bent Lane",
                [
                    [-117, 33.5],
                    [-116.999, 33.5],
                    [-116.9989059115, 33.5009969173],
                ],
            )
        ]

        result = normalize_features(roads, [])["segments"]

        self.assertEqual(
            [(item["id"], item["geometry"]["coordinates"]) for item in result],
            [
                ("overture:turn:0", [[-117, 33.5], [-116.999, 33.5]]),
                (
                    "overture:turn:1",
                    [
                        [-116.999, 33.5],
                        [-116.9989059115, 33.5009969173],
                    ],
                ),
            ],
        )

    def test_visual_crossing_without_connectors_does_not_split_roads(self):
        roads = [
            road("main", "residential", "Main Street", [[-0.001, 0], [0.001, 0]]),
            road(
                "cross",
                "residential",
                "Cross Street",
                [[0, -0.001], [0, 0.001]],
            ),
        ]

        result = normalize_features(roads, [])["segments"]

        self.assertEqual(
            [(item["id"], item["geometry"]["coordinates"]) for item in result],
            [
                ("overture:cross:0", [[0, -0.001], [0, 0.001]]),
                ("overture:main:0", [[-0.001, 0], [0.001, 0]]),
            ],
        )

    def test_does_not_split_a_straight_road_at_interior_connectors(self):
        roads = [
            road(
                "connected",
                "residential",
                "Connected Road",
                [[0, 0], [0.002, 0]],
                connectors=[
                    {"connector_id": "start", "at": 0.0},
                    {"connector_id": "junction", "at": 0.5},
                    {"connector_id": "end", "at": 1.0},
                ],
            )
        ]

        result = normalize_features(roads, [])["segments"]

        self.assertEqual(
            [(item["id"], item["geometry"]["coordinates"]) for item in result],
            [
                ("overture:connected:0", [[0, 0], [0.002, 0]]),
            ],
        )

    def test_splits_long_roads_so_no_segment_exceeds_one_hundred_homes(self):
        roads = [
            road(
                "long",
                "residential",
                "Long Road",
                [[0, 0], [0.002, 0]],
            )
        ]
        addresses = [
            address(
                "Long Road",
                0.00001 + index * 0.0000198,
                0.00001,
                number=str(index + 1),
            )
            for index in range(101)
        ]

        result = normalize_features(roads, addresses)["segments"]

        self.assertEqual([item["estimatedHomes"] for item in result], [100, 1])
        self.assertEqual(sum(len(item["addresses"]) for item in result), 101)
        self.assertEqual(result[0]["geometry"]["coordinates"][0], [0, 0])
        self.assertEqual(result[-1]["geometry"]["coordinates"][-1], [0.002, 0])

    def test_home_cap_preserves_addresses_that_share_the_same_position(self):
        roads = [
            road(
                "dense",
                "residential",
                "Dense Road",
                [[0, 0], [0.002, 0]],
            )
        ]
        addresses = [
            address("Dense Road", 0.001, 0.00001, number=str(index + 1))
            for index in range(201)
        ]

        result = normalize_features(roads, addresses)["segments"]

        self.assertEqual([item["estimatedHomes"] for item in result], [100, 100, 1])
        self.assertEqual(sum(len(item["addresses"]) for item in result), 201)

    def test_multilines_produce_stable_order_ids_and_exact_output_contract(self):
        roads = [
            road("z", "living_street", "Zulu Road", [[0, 0.003], [0.001, 0.003]]),
            road(
                "a",
                "residential",
                "Alpha Avenue",
                [
                    [[0, 0], [0.001, 0]],
                    [[0, 0.001], [0.001, 0.001]],
                ],
                "MultiLineString",
            ),
        ]
        addresses = [
            address("Alpha Ave.", 0.0005, 0.00105),
            address("Alpha Avenue", 0.0005, 0.00005),
        ]
        expected = [
            {
                "id": "overture:a:0",
                "sourceSegmentId": "a",
                "roadGroupId": "road-group:overture:a:0",
                "roadClass": "residential",
                "streetName": "Alpha Avenue",
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[0, 0], [0.001, 0]],
                },
                "estimatedHomes": 1,
                "addresses": [
                    {
                        "number": None,
                        "street": "Alpha Avenue",
                        "locality": None,
                        "postcode": None,
                        "position": [0.0005, 0.00005],
                    }
                ],
                "activationKind": "automatic",
            },
            {
                "id": "overture:a:1",
                "sourceSegmentId": "a",
                "roadGroupId": "road-group:overture:a:1",
                "roadClass": "residential",
                "streetName": "Alpha Avenue",
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[0, 0.001], [0.001, 0.001]],
                },
                "estimatedHomes": 1,
                "addresses": [
                    {
                        "number": None,
                        "street": "Alpha Ave.",
                        "locality": None,
                        "postcode": None,
                        "position": [0.0005, 0.00105],
                    }
                ],
                "activationKind": "automatic",
            },
            {
                "id": "overture:z:0",
                "sourceSegmentId": "z",
                "roadGroupId": "road-group:overture:z:0",
                "roadClass": "living_street",
                "streetName": "Zulu Road",
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[0, 0.003], [0.001, 0.003]],
                },
                "estimatedHomes": 0,
                "addresses": [],
                "activationKind": "automatic",
            },
        ]

        self.assertEqual(normalize_features(roads, addresses)["segments"], expected)
        self.assertEqual(
            normalize_features(list(reversed(roads)), list(reversed(addresses)))["segments"],
            expected,
        )

    def test_map_buildings_add_only_address_confirmed_fema_fallbacks(self):
        overture = [
            building(
                "overture-covered",
                "house",
                [
                    [0, 0],
                    [0.0001, 0],
                    [0.0001, 0.0001],
                    [0, 0.0001],
                    [0, 0],
                ],
            )
        ]
        addresses = [
            address("Home Road", 0.00005, 0.00005, number="1", source_id="address-covered"),
            address("Home Road", 0.001, 0.001, number="2", source_id="address-missing"),
            address("Home Road", 0.002, 0.002, number="3", source_id="address-outbuilding"),
        ]
        fema = [
            {
                "id": "fema-home",
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [
                        [
                            [0.00098, 0.00098],
                            [0.00102, 0.00098],
                            [0.00102, 0.00102],
                            [0.00098, 0.00102],
                            [0.00098, 0.00098],
                        ]
                    ],
                },
                "properties": {
                    "PRIM_OCC": "Single Family Dwelling",
                    "OUTBLDG": None,
                    "SOURCE": "FEMA",
                    "PROD_DATE": 1735776000000,
                    "IMAGE_DATE": None,
                },
            },
            {
                "id": "fema-shed",
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [
                        [
                            [0.00198, 0.00198],
                            [0.00202, 0.00198],
                            [0.00202, 0.00202],
                            [0.00198, 0.00202],
                            [0.00198, 0.00198],
                        ]
                    ],
                },
                "properties": {
                    "PRIM_OCC": "Single Family Dwelling",
                    "OUTBLDG": 1,
                },
            },
        ]

        result = select_map_buildings(addresses, overture, fema)

        self.assertEqual(
            [(item["source"], item["sourceId"]) for item in result],
            [("fema", "fema-home"), ("overture", "overture-covered")],
        )
        fallback = result[0]
        self.assertEqual(fallback["fema"]["addressSourceId"], "address-missing")
        self.assertLessEqual(fallback["fema"]["distanceMeters"], 10)
        self.assertEqual(fallback["fema"]["occupancy"], "Single Family Dwelling")
        self.assertFalse(fallback["fema"]["outbuilding"])
        self.assertEqual(
            fallback["fema"]["productDate"],
            "2025-01-02T00:00:00+00:00",
        )

    def test_map_buildings_add_row_gap_fema_between_same_side_neighbors(self):
        roads = [
            road(
                "home-road",
                "residential",
                "Home Road",
                [[-0.001, 0], [0.001, 0]],
            )
        ]
        overture = [
            building("left-home", "house", box(-12, 20)),
            building("right-home", "house", box(12, 20)),
        ]
        addresses = [
            address(
                "Home Road",
                -5 / 111_320,
                20 / 111_320,
                number="20",
                source_id="address-20",
            ),
            address(
                "Home Road",
                -12 / 111_320,
                20 / 111_320,
                number="18",
                source_id="neighbor-left",
            ),
            address(
                "Home Road",
                12 / 111_320,
                20 / 111_320,
                number="22",
                source_id="neighbor-right",
            ),
        ]

        result = select_map_buildings(
            addresses,
            overture,
            [fema_building("missing-home", box(0, 20))],
            roads,
        )

        self.assertEqual(
            [(item["source"], item["sourceId"]) for item in result],
            [
                ("fema", "missing-home"),
                ("overture", "left-home"),
                ("overture", "right-home"),
            ],
        )
        self.assertEqual(result[0]["fema"]["addressSourceId"], "address-20")

    def test_map_building_metrics_separate_direct_and_row_gap(self):
        roads = [
            road(
                "home-road",
                "residential",
                "Home Road",
                [[-0.002, 0], [0.002, 0]],
            )
        ]
        overture = [
            building("left-home", "house", box(-12, 20)),
            building("right-home", "house", box(12, 20)),
        ]
        addresses = [
            address(
                "Home Road",
                0,
                20 / 111_320,
                number="20",
                source_id="row-gap-address",
            ),
            address(
                "Home Road",
                -12 / 111_320,
                20 / 111_320,
                number="18",
                source_id="left-address",
            ),
            address(
                "Home Road",
                12 / 111_320,
                20 / 111_320,
                number="22",
                source_id="right-address",
            ),
            address(
                "Home Road",
                100 / 111_320,
                20 / 111_320,
                number="30",
                source_id="direct-address",
            ),
        ]

        selected, metrics = select_map_buildings(
            addresses,
            overture,
            [
                fema_building("row-gap", box(0, 20)),
                fema_building("direct-gap", box(100, 20)),
            ],
            roads,
            include_metrics=True,
        )

        self.assertEqual(
            [(item["source"], item["sourceId"]) for item in selected],
            [
                ("fema", "direct-gap"),
                ("fema", "row-gap"),
                ("overture", "left-home"),
                ("overture", "right-home"),
            ],
        )
        self.assertEqual(
            metrics,
            {
                "rawOvertureBuildings": 2,
                "rawFemaStructures": 2,
                "selectedOvertureBuildings": 2,
                "directFemaGapFills": 1,
                "rowGapFemaGapFills": 1,
                "femaResolvedBuildings": 2,
                "selectedMapBuildings": 4,
            },
        )

    def test_map_buildings_reject_unbracketed_and_bad_shape_row_gaps(self):
        roads = [
            road(
                "home-road",
                "residential",
                "Home Road",
                [[-0.001, 0], [0.001, 0]],
            )
        ]
        overture = [
            building("left-home", "house", box(-19, 20)),
            building("right-home", "house", box(19, 20)),
        ]
        addresses = [
            address(
                "Home Road",
                33 / 111_320,
                20 / 111_320,
                number="38",
                source_id="address-unbracketed",
            ),
            address(
                "Home Road",
                -5 / 111_320,
                20 / 111_320,
                number="20",
                source_id="address-skinny",
            ),
        ]

        result = select_map_buildings(
            addresses,
            overture,
            [
                fema_building("unbracketed", box(38, 20)),
                fema_building("skinny", box(0, 20, height_meters=2)),
            ],
            roads,
        )

        self.assertEqual(
            [(item["source"], item["sourceId"]) for item in result],
            [("overture", "left-home"), ("overture", "right-home")],
        )

    def test_map_buildings_reject_low_compactness_row_gap_with_typical_area(self):
        roads = [
            road(
                "home-road",
                "residential",
                "Home Road",
                [[-0.001, 0], [0.001, 0]],
            )
        ]
        overture = [
            building("left-home", "house", box(-17, 20)),
            building("right-home", "house", box(17, 20)),
        ]
        addresses = [
            address(
                "Home Road",
                -2 / 111_320,
                20 / 111_320,
                number="20",
                source_id="address-20",
            ),
            address(
                "Home Road",
                -17 / 111_320,
                20 / 111_320,
                number="18",
                source_id="neighbor-left",
            ),
            address(
                "Home Road",
                17 / 111_320,
                20 / 111_320,
                number="22",
                source_id="neighbor-right",
            ),
        ]

        result = select_map_buildings(
            addresses,
            overture,
            [fema_building("skinny", box(0, 20, width_meters=4, height_meters=25))],
            roads,
        )

        self.assertEqual(
            [(item["source"], item["sourceId"]) for item in result],
            [("overture", "left-home"), ("overture", "right-home")],
        )

    def test_row_gap_ignores_closer_buildings_outside_the_setback_row(self):
        roads = [
            road(
                "home-road",
                "residential",
                "Home Road",
                [[-0.001, 0], [0.001, 0]],
            )
        ]
        overture = [
            building("left-home", "house", box(-19, 20)),
            building("right-home", "house", box(19, 20)),
            building("backyard-structure", "house", box(5, 60)),
        ]
        addresses = [
            address(
                "Home Road",
                -5 / 111_320,
                20 / 111_320,
                number="20",
                source_id="address-20",
            ),
            address(
                "Home Road",
                -19 / 111_320,
                20 / 111_320,
                number="18",
                source_id="neighbor-left",
            ),
            address(
                "Home Road",
                19 / 111_320,
                20 / 111_320,
                number="22",
                source_id="neighbor-right",
            ),
        ]

        result = select_map_buildings(
            addresses,
            overture,
            [fema_building("missing-home", box(0, 20))],
            roads,
        )

        self.assertIn(
            ("fema", "missing-home"),
            [(item["source"], item["sourceId"]) for item in result],
        )

    def test_row_gap_requires_addressed_overture_homes_on_both_sides(self):
        roads = [
            road(
                "home-road",
                "residential",
                "Home Road",
                [[-0.001, 0], [0.001, 0]],
            )
        ]
        overture = [
            building("left-unaddressed", "house", box(-19, 20)),
            building("right-unaddressed", "house", box(19, 20)),
        ]
        addresses = [
            address(
                "Home Road",
                -5 / 111_320,
                20 / 111_320,
                number="20",
                source_id="address-20",
            )
        ]

        result = select_map_buildings(
            addresses,
            overture,
            [fema_building("not-a-confirmed-gap", box(0, 20))],
            roads,
        )

        self.assertNotIn(
            ("fema", "not-a-confirmed-gap"),
            [(item["source"], item["sourceId"]) for item in result],
        )


class ImportCompletenessTest(TestCase):
    center = [-117.0, 33.5]
    radius_miles = 1

    def test_infers_each_unnamed_hillsdale_source_road_and_assigns_every_address_once(self):
        roads = []
        addresses = []
        address_counts = [7, 7, 7, 8]
        for source_index, address_count in enumerate(address_counts):
            start = -117.002 + source_index * 0.001
            roads.append(
                road(
                    f"hillsdale-{source_index}",
                    "residential",
                    None,
                    [[start, 33.5], [start + 0.001, 33.5]],
                )
            )
            for address_index in range(address_count):
                addresses.append(
                    address(
                        "HILLSDALE HEIGHTS",
                        start + (address_index + 1) * 0.001 / (address_count + 1),
                        33.5001,
                    )
                )

        result = normalize_features(roads, addresses)

        self.assertEqual(
            {segment["streetName"] for segment in result["segments"]},
            {"Hillsdale Heights"},
        )
        self.assertEqual(
            sum(segment["estimatedHomes"] for segment in result["segments"]), 29
        )
        self.assertEqual(result["quality"], {
            "totalAddresses": 29,
            "assignedAddresses": 29,
            "spatiallyAssignedAddresses": 0,
            "inferredRoads": 4,
            "unmatchedAddresses": 0,
            "unresolvedClusters": 0,
            "totalResidentialBuildings": 0,
            "fallbackBuildings": 0,
            "unmatchedResidentialBuildings": 0,
            "populatedUnnamedRoads": 0,
            "buildingAddressDisagreements": 0,
            "warnings": [],
        })

    def test_two_nearby_addresses_do_not_infer_an_unnamed_road(self):
        roads = [
            road("two", "residential", None, [[-117, 33.5], [-116.999, 33.5]])
        ]
        addresses = [
            address("Short Road", -116.9997, 33.5001),
            address("Short Rd", -116.9993, 33.5001),
        ]

        result = normalize_features(roads, addresses)

        self.assertEqual(
            [
                (segment["streetName"], segment["activationKind"])
                for segment in result["segments"]
            ],
            [("Unnamed road", "hidden")],
        )
        self.assertEqual(result["quality"]["inferredRoads"], 0)
        self.assertEqual(result["quality"]["assignedAddresses"], 2)
        self.assertEqual(result["quality"]["populatedUnnamedRoads"], 1)

    def test_equal_top_name_counts_do_not_infer_an_unnamed_road(self):
        roads = [
            road("tied", "residential", None, [[-117, 33.5], [-116.999, 33.5]])
        ]
        addresses = [
            address("Maple Road", -116.9998, 33.5001),
            address("Maple Rd", -116.9996, 33.5001),
            address("Oak Road", -116.9994, 33.5001),
            address("Oak Rd", -116.9992, 33.5001),
        ]

        result = normalize_features(roads, addresses)

        self.assertEqual(
            [
                (segment["streetName"], segment["activationKind"])
                for segment in result["segments"]
            ],
            [("Unnamed road", "hidden")],
        )
        self.assertEqual(result["quality"]["inferredRoads"], 0)
        self.assertEqual(result["quality"]["populatedUnnamedRoads"], 1)
        self.assertEqual(
            result["quality"]["warnings"],
            ["1 populated road group still has no supported street name."],
        )

    def test_blank_nearby_address_prevents_eighty_percent_unnamed_road_inference(self):
        roads = [
            road("blank", "residential", None, [[-117, 33.5], [-116.999, 33.5]])
        ]
        addresses = [
            address("Main Road", -116.9998, 33.5001),
            address("Main Rd", -116.9996, 33.5001),
            address("Main Road", -116.9994, 33.5001),
            address("", -116.9992, 33.5001),
        ]

        result = normalize_features(roads, addresses)

        self.assertEqual(result["segments"][0]["activationKind"], "hidden")
        self.assertEqual(result["segments"][0]["estimatedHomes"], 4)
        self.assertEqual(
            [item["street"] for item in result["segments"][0]["addresses"]],
            ["Main Rd", "Main Road", "Main Road"],
        )
        self.assertEqual(result["quality"]["assignedAddresses"], 4)
        self.assertEqual(result["quality"]["populatedUnnamedRoads"], 1)

    def test_reports_three_unresolved_addresses_without_rejecting_the_import(self):
        addresses = [
            address("Lost Lane", -116.9998, 33.5),
            address("Lost Ln", -116.9996, 33.5),
            address("Lost Lane", -116.9994, 33.5),
        ]

        try:
            result = normalize_features([], addresses)
        except ValueError as error:
            self.fail(f"valid import was rejected: {error}")

        self.assertEqual(result["segments"], [])
        self.assertEqual(result["quality"]["unmatchedAddresses"], 3)
        self.assertEqual(result["quality"]["unresolvedClusters"], 1)

    def test_bounding_box_corner_addresses_are_normalized_outside_the_circle(self):
        roads = [
            road(
                "corner",
                "residential",
                "Corner Lane",
                [[-116.988, 33.512], [-116.987, 33.513]],
            )
        ]
        addresses = [
            address("Corner Lane", -116.9875, 33.5125),
        ]

        result = normalize_features(roads, addresses)

        self.assertEqual(result["quality"], {
            "totalAddresses": 1,
            "assignedAddresses": 1,
            "spatiallyAssignedAddresses": 0,
            "inferredRoads": 0,
            "unmatchedAddresses": 0,
            "unresolvedClusters": 0,
            "totalResidentialBuildings": 0,
            "fallbackBuildings": 0,
            "unmatchedResidentialBuildings": 0,
            "populatedUnnamedRoads": 0,
            "buildingAddressDisagreements": 0,
            "warnings": [],
        })
        self.assertEqual(result["segments"][0]["estimatedHomes"], 1)


class BenchmarkMetricsTest(TestCase):
    def test_run_area_uses_the_real_normalized_projection(self):
        sources = (
            [road("oak", "residential", "Oak Road", [[0, 0], [0.001, 0]])],
            [
                address(
                    "Oak Road",
                    0.0002 + index * 0.0002,
                    0.00005,
                    number=str(index + 1),
                )
                for index in range(4)
            ],
            [],
        )
        reference = list(sources[1])

        with (
            patch.object(benchmark_module, "AREAS", {"fixture-area": (0, 0, 0.1)}),
            patch.object(benchmark_module, "download_features", return_value=sources),
            patch.object(
                benchmark_module,
                "download_nad_reference",
                return_value=reference,
            ),
            patch.object(benchmark_module, "download_fema_features", return_value=[]),
        ):
            result = benchmark_module.run_area("fixture-area", TEST_SOURCE)

        self.assertEqual(result["area"], "fixture-area")
        self.assertNotIn("apartments", result)
        self.assertEqual(result["importQuality"]["assignedAddresses"], 4)
        self.assertEqual(result["benchmark"]["classification"], "high_confidence")

    def test_building_audit_reports_false_positives_and_false_negatives(self):
        result = benchmark_module.audit_metrics(
            selected_ids={"accepted", "false-positive"},
            expected_ids={"accepted", "missed"},
            reviewed_ids={"accepted", "false-positive", "missed"},
        )

        self.assertEqual(
            result,
            {
                "reviewedCandidates": 3,
                "expectedAccepted": 2,
                "selectedReviewed": 2,
                "truePositives": 1,
                "falsePositiveIds": ["false-positive"],
                "falseNegativeIds": ["missed"],
                "precision": 0.5,
                "recall": 0.5,
                "passed": False,
            },
        )

    def test_classifies_exact_high_confidence_and_usable_boundaries(self):
        classify = importer_module._benchmark_classification

        self.assertEqual(
            classify(0.95, 0.99, 0.98, 0.9, 0, 100),
            {
                "severeOutlierRate": 0,
                "highConfidenceFailedMetrics": [],
                "usableFailedMetrics": [],
                "classification": "high_confidence",
            },
        )
        self.assertEqual(
            classify(0.9, 0.99, 0.9, 0.85, 3, 100),
            {
                "severeOutlierRate": 0.03,
                "highConfidenceFailedMetrics": [
                    "addressAssignmentRate",
                    "roadNameAccuracy",
                    "segmentCountAccuracy",
                    "severeOutlierRate",
                ],
                "usableFailedMetrics": [],
                "classification": "usable_with_warnings",
            },
        )

    def test_classifies_every_usable_floor_failure_as_below_usable(self):
        classify = importer_module._benchmark_classification
        cases = [
            (0.8999, 0.99, 0.9, 0.85, 3, 100),
            (0.9, 0.9899, 0.9, 0.85, 3, 100),
            (0.9, 0.99, 0.8999, 0.85, 3, 100),
            (0.9, 0.99, 0.9, 0.8499, 3, 100),
            (0.9, 0.99, 0.9, 0.85, 4, 100),
        ]

        for case in cases:
            with self.subTest(case=case):
                self.assertEqual(
                    classify(*case)["classification"],
                    "below_usable_floor",
                )

    def test_treats_direction_abbreviations_as_the_same_road_name(self):
        reference = [
            address("West 900 North", 0.0002 + index * 0.0002, 0.00005, number=str(index + 1))
            for index in range(4)
        ]
        normalized = normalized_result(
            [road("west", "residential", "W 900 N", [[0, 0], [0.001, 0]])],
            reference,
        )

        result = normalized.benchmark_projection(reference)["benchmark"]

        self.assertEqual(result["roadNameAccuracy"], 1.0)
        self.assertEqual(result["incorrectRoadNames"], [])

    def test_counts_duplicate_unit_points_as_one_reference_premise(self):
        reference = [
            address(
                "Oak Road",
                0.0002 + house * 0.0001 + duplicate * 0.000000001,
                0.00005,
                number=str(house + 1),
            )
            for house in range(5)
            for duplicate in range(50)
        ]
        normalized = normalized_result(
            [road("oak", "residential", "Oak Road", [[0, 0], [0.001, 0]])],
            [
                address(
                    "Oak Road",
                    0.0002 + house * 0.0001,
                    0.00005,
                    number=str(house + 1),
                )
                for house in range(5)
            ],
        )

        result = normalized.benchmark_projection(reference)["benchmark"]

        self.assertEqual(result["rawReferencePoints"], 250)
        self.assertEqual(result["referenceAddresses"], 5)
        self.assertEqual(result["duplicateReferencePoints"], 245)
        self.assertEqual(result["accurateSegments"], 1)
        self.assertEqual(result["severeOutliers"], 0)

    def test_excludes_detected_apartment_premises_from_street_count_accuracy(self):
        reference = [
            address("Oak Road", 0.0002, 0.00005, number="10")
            for _ in range(20)
        ] + [
            address("Oak Road", 0.0004 + index * 0.0001, 0.00005, number=str(20 + index))
            for index in range(3)
        ]
        normalized = NormalizedImportResult(
            _segments=[
                {
                    "id": "oak",
                    "sourceSegmentId": "source-oak",
                    "streetName": "Oak Road",
                    "geometry": {"type": "LineString", "coordinates": [[0, 0], [0.001, 0]]},
                    "estimatedHomes": 3,
                }
            ],
            _apartment_sites=[
                {
                    "members": [
                        {
                            "address": "10 Oak Road, Test City, 12345",
                            "position": [0.0002, 0.00005],
                        }
                    ],
                }
            ],
            _quality={
                "assignedAddresses": 3,
                "totalAddresses": 3,
            },
        )

        result = normalized.benchmark_projection(reference)["benchmark"]

        self.assertEqual(result["referencePremises"], 4)
        self.assertEqual(result["apartmentReferencePremises"], 1)
        self.assertEqual(result["referenceAddresses"], 3)
        self.assertEqual(result["duplicateReferencePoints"], 19)
        self.assertEqual(result["segmentCountAccuracy"], 1.0)

    def test_reports_literal_reliability_rates_for_reference_addresses(self):
        roads = [
            road("oak", "residential", "Oak Road", [[0, 0], [0.001, 0]]),
            road("pine", "residential", "Pine Lane", [[0, 0.001], [0.001, 0.001]]),
        ]
        reference = [
            address(
                street,
                0.0002 + index * 0.0002,
                latitude,
                number=str(index + 1),
            )
            for street, latitude in [("Oak Rd", 0.00005), ("Pine Ln", 0.00105)]
            for index in range(4)
        ]
        normalized = normalized_result(roads, reference)

        self.assertEqual(
            normalized.benchmark_projection(reference)["benchmark"],
            {
                "referenceAddresses": 8,
                "referencePremises": 8,
                "apartmentReferencePremises": 0,
                "rawReferencePoints": 8,
                "duplicateReferencePoints": 0,
                "knownResidentialRoads": 2,
                "representedResidentialRoads": 2,
                "correctlyNamedResidentialRoads": 2,
                "unrepresentedRoadNames": [],
                "incorrectRoadNames": [],
                "evaluatedSegments": 2,
                "accurateSegments": 2,
                "severeOutliers": 0,
                "severeOutlierSegments": [],
                "addressAssignmentRate": 1.0,
                "roadRepresentationRate": 1.0,
                "roadNameAccuracy": 1.0,
                "segmentCountAccuracy": 1.0,
                "severeOutlierRate": 0,
                "highConfidenceFailedMetrics": [],
                "usableFailedMetrics": [],
                "classification": "high_confidence",
            },
        )

    def test_names_each_failed_reliability_metric(self):
        reference = [
            address("Oak Road", 0.0002 + index * 0.0002, 0.00005, number=str(index))
            for index in range(4)
        ]
        normalized = normalized_result(
            [road("oak", "residential", "Oak Road", [[0, 0], [0.001, 0]])],
            [],
        )

        result = normalized.benchmark_projection(reference)["benchmark"]

        self.assertEqual(
            result["highConfidenceFailedMetrics"],
            ["addressAssignmentRate", "segmentCountAccuracy"],
        )
        self.assertEqual(
            result["usableFailedMetrics"],
            ["addressAssignmentRate", "segmentCountAccuracy"],
        )
        self.assertEqual(result["classification"], "below_usable_floor")

    def test_benchmark_cli_accepts_usable_holdouts_and_rejects_below_floor(self):
        areas = {
            "high": (0, 0, 1),
            "usable": (0, 0, 1),
        }
        classifications = {
            "high": "high_confidence",
            "usable": "usable_with_warnings",
        }

        def result(name, _source, _cache_dir):
            return {
                "area": name,
                "benchmark": {"classification": classifications[name]},
            }

        with (
            patch.object(benchmark_module, "AREAS", areas),
            patch.object(
                benchmark_module, "select_source", side_effect=select_test_source
            ),
            patch.object(benchmark_module, "run_area", side_effect=result),
            patch.object(
                benchmark_module,
                "run_building_audit",
                return_value={"passed": True},
            ),
            redirect_stdout(StringIO()),
        ):
            self.assertTrue(benchmark_module.main([]))
            classifications["usable"] = "below_usable_floor"
            self.assertFalse(benchmark_module.main([]))

    def test_benchmark_cli_rejects_a_building_audit_regression(self):
        areas = {"usable": (0, 0, 1)}
        area_result = {
            "area": "usable",
            "benchmark": {"classification": "usable_with_warnings"},
        }
        audit = {
            "falsePositiveIds": ["false-positive"],
            "falseNegativeIds": [],
            "precision": 0.5,
            "recall": 1.0,
            "passed": False,
        }

        with (
            patch.object(benchmark_module, "AREAS", areas),
            patch.object(
                benchmark_module, "select_source", side_effect=select_test_source
            ),
            patch.object(benchmark_module, "run_area", return_value=area_result),
            patch.object(benchmark_module, "run_building_audit", return_value=audit),
            redirect_stdout(StringIO()),
        ):
            self.assertFalse(benchmark_module.main([]))
            audit["falsePositiveIds"] = []
            audit["precision"] = 1.0
            audit["passed"] = True
            self.assertTrue(benchmark_module.main([]))

    def test_benchmark_cache_reuses_the_exact_downloaded_sources(self):
        sources = (
            [road("oak", "residential", "Oak Road", [[0, 0], [0.001, 0]])],
            [address("Oak Road", 0.0005, 0.00005, number="1")],
            [],
        )
        reference = [address("Oak Road", 0.0005, 0.00005, number="1")]
        fema = [fema_building("fema-home", box(0, 20))]
        with (
            TemporaryDirectory() as directory,
            patch.object(benchmark_module, "download_features", return_value=sources) as download,
            patch.object(
                benchmark_module,
                "download_nad_reference",
                return_value=reference,
            ) as download_reference,
            patch.object(
                benchmark_module,
                "download_fema_features",
                return_value=fema,
            ) as download_fema,
        ):
            first = benchmark_module.load_sources(
                "test-area", 0, 0, 1, TEST_SOURCE, directory
            )
            second = benchmark_module.load_sources(
                "test-area", 0, 0, 1, TEST_SOURCE, directory
            )

        self.assertEqual(first, (*sources, reference, fema))
        self.assertEqual(second, first)
        download.assert_called_once_with(0, 0, 1, TEST_RELEASE)
        download_reference.assert_called_once_with(0, 0, 1)
        download_fema.assert_called_once_with(0, 0, 1)

    def test_benchmark_replaces_legacy_cache_without_complete_map_buildings(self):
        current_sources = (
            [road("oak", "residential", "Oak Road", [[0, 0], [0.001, 0]])],
            [address("Oak Road", 0.0005, 0.00005, number="1")],
            [building("complete-footprint", "house", box(0, 20))],
        )
        reference = [address("Oak Road", 0.0005, 0.00005, number="1")]
        fema = [fema_building("fema-home", box(0, 20))]
        with TemporaryDirectory() as directory:
            benchmark_module.Path(directory, "test-area.json").write_text(
                json.dumps(
                    {
                        "cacheVersion": 3,
                        "center": [0, 0],
                        "radiusMiles": 1,
                        "roads": current_sources[0],
                        "addresses": current_sources[1],
                        "buildings": [],
                        "reference": reference,
                        "fema": fema,
                    }
                ),
                encoding="utf-8",
            )
            with (
                patch.object(
                    benchmark_module,
                    "download_features",
                    return_value=current_sources,
                ) as download,
                patch.object(
                    benchmark_module,
                    "download_nad_reference",
                    return_value=reference,
                ),
                patch.object(
                    benchmark_module,
                    "download_fema_features",
                    return_value=fema,
                ),
            ):
                result = benchmark_module.load_sources(
                    "test-area", 0, 0, 1, TEST_SOURCE, directory
                )

        self.assertEqual(result, (*current_sources, reference, fema))
        download.assert_called_once_with(0, 0, 1, TEST_RELEASE)

    def test_building_audit_reuses_its_complete_dedicated_cache(self):
        fixture = {"center": [0, 0], "radiusMiles": 1}
        cached = {
            "cacheVersion": benchmark_module.CACHE_VERSION,
            "release": TEST_RELEASE,
            "schemaVersion": TEST_SOURCE.schema_version,
            **fixture,
            "roads": [road("oak", "residential", "Oak Road", [[0, 0], [0.001, 0]])],
            "addresses": [address("Oak Road", 0.0005, 0.00005, number="1")],
            "buildings": [building("complete-footprint", "house", box(0, 20))],
        }
        with TemporaryDirectory() as directory:
            benchmark_module.Path(directory, "temecula-building-audit.json").write_text(
                json.dumps(cached),
                encoding="utf-8",
            )
            with patch.object(
                benchmark_module,
                "download_features",
                side_effect=AssertionError("complete audit cache must be reused"),
            ):
                result = benchmark_module.load_audit_overture(
                    fixture, TEST_SOURCE, directory
                )

        self.assertEqual(result, (cached["roads"], cached["addresses"], cached["buildings"]))

    def test_benchmark_and_audit_refresh_caches_from_another_or_unknown_release(self):
        fixture = {"center": [0, 0], "radiusMiles": 1}
        for audit in (False, True):
            for release, schema_version in (
                (None, None),
                ("2026-08-19.0", "2.0.0"),
                (TEST_RELEASE, None),
                (TEST_RELEASE, "2.1.0"),
            ):
                with self.subTest(
                    audit=audit, release=release, schema_version=schema_version
                ), TemporaryDirectory() as directory:
                    cache = {
                        "cacheVersion": benchmark_module.CACHE_VERSION,
                        **fixture,
                        "roads": ["stale road"],
                        "addresses": [],
                        "buildings": [],
                        "reference": [],
                        "fema": [],
                    }
                    if release is not None:
                        cache["release"] = release
                    if schema_version is not None:
                        cache["schemaVersion"] = schema_version
                    filename = "temecula-building-audit.json" if audit else "test-area.json"
                    cache_path = Path(directory, filename)
                    cache_path.write_text(json.dumps(cache), encoding="utf-8")
                    with (
                        patch.object(
                            benchmark_module, "download_features", return_value=([], [], [])
                        ) as download,
                        patch.object(benchmark_module, "download_nad_reference", return_value=[]),
                        patch.object(benchmark_module, "download_fema_features", return_value=[]),
                    ):
                        if audit:
                            result = benchmark_module.load_audit_overture(
                    fixture, TEST_SOURCE, directory
                )
                        else:
                            result = benchmark_module.load_sources(
                    "test-area", 0, 0, 1, TEST_SOURCE, directory
                )
                    download.assert_called_once_with(0, 0, 1, TEST_RELEASE)
                    self.assertEqual(result[0], [])
                    self.assertEqual(
                        json.loads(cache_path.read_text(encoding="utf-8"))["release"],
                        TEST_RELEASE,
                    )


class ImportBoundaryTest(TestCase):
    def test_production_download_reuses_and_closes_one_connection(self):
        for failure in (None, "INSTALL", "theme=transportation", "theme=base"):
            with self.subTest(failure=failure):
                connection = Mock()

                def execute(sql, parameters=None):
                    if failure and failure in sql:
                        raise RuntimeError("download failed")
                    return Mock(fetchall=lambda: [])

                connection.execute.side_effect = execute
                connect = Mock(return_value=connection)
                with patch.dict(
                    sys.modules, {"duckdb": Mock(connect=connect)}
                ), redirect_stderr(StringIO()):
                    if failure:
                        with self.assertRaisesRegex(RuntimeError, "download failed"):
                            importer_module.download_overture_features(
                                0, 0, 1, TEST_RELEASE
                            )
                    else:
                        result = importer_module.download_overture_features(
                                0, 0, 1, TEST_RELEASE
                            )
                        self.assertEqual(result, ([], [], [], []))
                        sql = [call.args[0] for call in connection.execute.call_args_list]
                        self.assertEqual(sum("INSTALL" in item for item in sql), 1)
                        # The file index read plus one query per dataset.
                        self.assertEqual(sum("read_parquet" in item for item in sql), 5)
                connect.assert_called_once_with()
                connection.close.assert_called_once_with()

    def indexed_download(self, index_rows):
        """Run the production download against a fake connection and return its SQL."""
        calls = []

        def execute(sql, parameters=None):
            calls.append(sql)
            if isinstance(index_rows, Exception) and "collections.parquet" in sql:
                raise index_rows
            rows = index_rows if "collections.parquet" in sql else []
            return Mock(fetchall=lambda: rows)

        connection = Mock(execute=Mock(side_effect=execute))
        stderr = StringIO()
        with patch.dict(
            sys.modules, {"duckdb": Mock(connect=Mock(return_value=connection))}
        ), redirect_stderr(stderr):
            result = importer_module.download_overture_features(
                -117.1, 33.5, 1, TEST_RELEASE
            )
        self.assertEqual(result, ([], [], [], []))
        reads = [sql for sql in calls if "read_parquet" in sql]
        self.assertEqual(len(reads), 5)
        self.assertIn(
            f"https://stac.overturemaps.org/{TEST_RELEASE}/collections.parquet",
            reads[0],
        )
        data_sql = {
            dataset: next(sql for sql in calls if dataset.removesuffix("*") in sql)
            for dataset in importer_module.INDEX_COLLECTIONS
        }
        warnings = "".join(
            line
            for line in stderr.getvalue().splitlines(keepends=True)
            if line.startswith("WARNING:")
        )
        return data_sql, warnings

    def index_rows(self, **overrides):
        public = "https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/release"
        rows = {
            dataset: [
                (
                    collection,
                    f"{public}/{TEST_RELEASE}/{dataset.removesuffix('*')}"
                    f"part-0000{number}-abc-c000.zstd.parquet",
                )
                for number in (2, 1)
            ]
            for dataset, collection in importer_module.INDEX_COLLECTIONS.items()
        }
        rows.update(overrides)
        return [row for dataset_rows in rows.values() for row in dataset_rows]

    def test_download_reads_only_index_selected_files(self):
        data_sql, stderr = self.indexed_download(self.index_rows())

        for dataset in importer_module.INDEX_COLLECTIONS:
            directory = f"s3://overturemaps-us-west-2/release/{TEST_RELEASE}/" + (
                dataset.removesuffix("*")
            )
            self.assertIn(
                f"read_parquet(['{directory}part-00001-abc-c000.zstd.parquet', "
                f"'{directory}part-00002-abc-c000.zstd.parquet'], "
                "hive_partitioning = true)",
                data_sql[dataset],
            )
            self.assertNotIn("/*", data_sql[dataset])
        self.assertEqual(stderr, "")

    def test_download_falls_back_to_the_glob_for_untrusted_or_missing_index_entries(self):
        public = "https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/release"
        building = importer_module.BUILDING_DATASET.removesuffix("*")
        file = "part-00001-abc-c000.zstd.parquet"
        untrusted = {
            "another host": f"https://example.com/release/{TEST_RELEASE}/{building}{file}",
            "another release": f"{public}/2026-11-18.0/{building}{file}",
            "another dataset": f"{public}/{TEST_RELEASE}/theme=base/type=land_use/{file}",
            "unsafe characters": f"{public}/{TEST_RELEASE}/{building}x'); DROP--.parquet",
            "nested path": f"{public}/{TEST_RELEASE}/{building}../{file}",
            "missing": None,
            "not text": [file],
        }
        for case, href in untrusted.items():
            with self.subTest(case=case):
                rows = self.index_rows(
                    **{importer_module.BUILDING_DATASET: [("building", href)]}
                )
                data_sql, stderr = self.indexed_download(rows)
                self.assertIn(
                    f"read_parquet('s3://overturemaps-us-west-2/release/{TEST_RELEASE}/"
                    f"{importer_module.BUILDING_DATASET}', hive_partitioning = true)",
                    data_sql[importer_module.BUILDING_DATASET],
                )
                self.assertIn("read_parquet([", data_sql[importer_module.SEGMENT_DATASET])
                self.assertEqual(
                    stderr,
                    "WARNING: Overture file index unusable for building; "
                    "reading whole datasets\n",
                )

        with self.subTest(case="one untrusted file among trusted ones"):
            rows = self.index_rows(
                **{
                    importer_module.BUILDING_DATASET: [
                        ("building", f"{public}/{TEST_RELEASE}/{building}{file}"),
                        ("building", untrusted["another host"]),
                    ]
                }
            )
            data_sql, stderr = self.indexed_download(rows)
            self.assertIn(
                f"{importer_module.BUILDING_DATASET}', hive_partitioning = true)",
                data_sql[importer_module.BUILDING_DATASET],
            )
            self.assertIn("unusable for building;", stderr)

        with self.subTest(case="no intersecting land-use file"):
            data_sql, stderr = self.indexed_download(
                self.index_rows(**{importer_module.LAND_USE_DATASET: []})
            )
            self.assertIn(
                f"{importer_module.LAND_USE_DATASET}', hive_partitioning = true)",
                data_sql[importer_module.LAND_USE_DATASET],
            )
            self.assertIn("read_parquet([", data_sql[importer_module.ADDRESS_DATASET])
            self.assertIn("unusable for land_use;", stderr)

    def test_download_falls_back_to_globs_when_the_index_cannot_be_read(self):
        data_sql, stderr = self.indexed_download(RuntimeError("HTTP 503 from provider"))

        for dataset, sql in data_sql.items():
            self.assertIn(f"{dataset}', hive_partitioning = true)", sql)
        self.assertEqual(
            stderr,
            "WARNING: Overture file index unusable for segment, address, building, "
            "land_use; reading whole datasets\n",
        )

    def test_cli_overlaps_fema_with_overture_and_waits_before_matching(self):
        fema_started = Event()
        overture_finished = Event()
        output = StringIO()

        def download(*args):
            try:
                self.assertTrue(fema_started.wait(5), "FEMA must start before Overture finishes")
                return [], [], [], []
            finally:
                overture_finished.set()

        def download_fema(*args):
            fema_started.set()
            self.assertTrue(overture_finished.wait(5))
            return [fema_building("fema-home", box(0, 0))]

        with redirect_stdout(output), redirect_stderr(StringIO()):
            main(
                ["--longitude", "0", "--latitude", "0", "--radius-miles", "1"],
                download=download,
                download_fema=download_fema,
                select=select_test_source,
            )
        self.assertEqual(json.loads(output.getvalue())["buildingMode"], "overture_fema")

    def test_download_apartment_areas_reads_only_explicit_apartment_land_use(self):
        class Result:
            def fetchall(self):
                return [
                    (
                        "area-1",
                        {"primary": "Sample Apartments"},
                        {"residential": "apartments"},
                        '{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,0]]]}',
                    )
                ]

        class Connection:
            def __init__(self):
                self.calls = []

            def execute(self, sql, parameters=None):
                self.calls.append((sql, parameters))
                return Result()

            def close(self):
                pass

        connection = Connection()
        with patch.dict(
            sys.modules,
            {"duckdb": type("DuckDB", (), {"connect": lambda: connection})},
        ):
            result = download_apartment_areas(0, 0, 1, TEST_RELEASE)

        self.assertEqual(
            result,
            [
                {
                    **apartment_area(
                        "area-1",
                        [[0, 0], [1, 0], [1, 1], [0, 0]],
                        name="Sample Apartments",
                    ),
                    "properties": {
                        "names": {"primary": "Sample Apartments"},
                        "source_tags": {"residential": "apartments"},
                    },
                }
            ],
        )
        query = connection.calls[-1]
        self.assertIn("theme=base/type=land_use/*", query[0])
        self.assertIn("class = 'residential'", query[0])
        self.assertIn("residential", query[0])
        self.assertIn("apartments", query[0])
        self.assertEqual(len(query[1]), 4)

    def test_enclosing_bbox_contains_the_circle_at_the_requested_latitude(self):
        west, south, east, north = enclosing_bbox(-117.1274, 33.5107, 1)

        self.assertAlmostEqual(west, -117.144758, places=6)
        self.assertAlmostEqual(south, 33.496227, places=6)
        self.assertAlmostEqual(east, -117.110042, places=6)
        self.assertAlmostEqual(north, 33.525173, places=6)

    def test_enclosing_bbox_covers_both_sides_of_the_antimeridian(self):
        west, _, east, _ = enclosing_bbox(179.99, 0, 1)

        self.assertEqual((west, east), (-180, 180))

    def test_download_sets_s3_region_before_bbox_queries_and_returns_complete_inputs(self):
        class Result:
            def __init__(self, rows):
                self.rows = rows

            def fetchall(self):
                return self.rows

        class Connection:
            def __init__(self):
                self.calls = []

            def execute(self, sql, parameters=None):
                self.calls.append((sql, parameters))
                if parameters is None:
                    return Result([])
                if "theme=transportation" in sql:
                    return Result(
                        [
                            (
                                "road-1",
                                {"primary": "Main Street"},
                                "residential",
                                [
                                    {"connector_id": "start", "at": 0.0},
                                    {"connector_id": "junction", "at": 0.5},
                                ],
                                '{"type":"LineString","coordinates":[[-1,0],[0,0],[1,0]]}',
                            )
                        ]
                    )
                if "theme=buildings" in sql:
                    return Result(
                        [
                            (
                                "building-1",
                                "building",
                                "house",
                                12.0,
                                4,
                                '{"type":"Polygon","coordinates":[[[0.2,0.00005],[0.3,0.00005],[0.3,0.00015],[0.2,0.00015],[0.2,0.00005]]]}',
                            )
                        ]
                    )
                return Result(
                    [
                        (
                            "address-1",
                            "10",
                            "Main Street",
                            "Temecula",
                            "92591",
                            "2B",
                            [
                                {"value": "California"},
                                {"value": "Temecula"},
                            ],
                            '{"type":"Point","coordinates":[0.25,0.0001]}',
                        )
                    ]
                )

            def close(self):
                pass

        connection = Connection()
        with patch.dict(
            sys.modules,
            {"duckdb": type("DuckDB", (), {"connect": lambda: connection})},
        ):
            roads, addresses, buildings = download_features(0, 0, 1, TEST_RELEASE)

        self.assertEqual(
            roads,
            [
                road(
                    "road-1",
                    "residential",
                    "Main Street",
                    [[-1, 0], [0, 0], [1, 0]],
                    connectors=[
                        {"connector_id": "start", "at": 0.0},
                        {"connector_id": "junction", "at": 0.5},
                    ],
                )
            ],
        )
        self.assertEqual(
            addresses,
            [
                address(
                    "Main Street",
                    0.25,
                    0.0001,
                    number="10",
                    postal_city="Temecula",
                    postcode="92591",
                    unit="2B",
                    address_levels=[
                        {"value": "California"},
                        {"value": "Temecula"},
                    ],
                    source_id="address-1",
                )
            ],
        )
        self.assertEqual(
            buildings,
            [
                building(
                    "building-1",
                    "house",
                    [
                        [0.2, 0.00005],
                        [0.3, 0.00005],
                        [0.3, 0.00015],
                        [0.2, 0.00015],
                        [0.2, 0.00005],
                    ],
                    height=12.0,
                    num_floors=4,
                )
            ],
        )
        self.assertEqual(
            connection.calls[:7],
            [
                ("SET GLOBAL allow_persistent_secrets=false", None),
                ("INSTALL spatial; LOAD spatial; INSTALL httpfs; LOAD httpfs", None),
                ("SET GLOBAL s3_region='us-west-2'", None),
                ("SET GLOBAL s3_access_key_id=''", None),
                ("SET GLOBAL s3_secret_access_key=''", None),
                ("SET GLOBAL s3_session_token=''", None),
                ("SET GLOBAL http_timeout=30", None),
            ],
        )
        bbox_calls = connection.calls[7:]
        for sql, parameters in bbox_calls:
            self.assertIn(f"release/{TEST_RELEASE}/", sql)
            self.assertIn("bbox.xmin <= ?", sql)
            self.assertIn("bbox.xmax >= ?", sql)
            self.assertIn("bbox.ymin <= ?", sql)
            self.assertIn("bbox.ymax >= ?", sql)
            self.assertNotIn("ST_Clip", sql)
            self.assertEqual(len(parameters), 4)
            for actual, expected in zip(
                parameters,
                [0.014473158, -0.014473158, 0.014473158, -0.014473158],
            ):
                self.assertAlmostEqual(actual, expected, places=9)
        road_sql = bbox_calls[0][0]
        self.assertIn("id, names, class, connectors", road_sql)
        self.assertIn("subtype = 'road'", road_sql)
        self.assertNotIn("sources", road_sql)
        self.assertNotIn("ORDER BY id", road_sql)
        address_sql = bbox_calls[1][0]
        self.assertIn("theme=addresses/type=address/*", address_sql)
        self.assertIn("SELECT id, number", address_sql)
        self.assertIn("street", address_sql)
        self.assertIn("number", address_sql)
        self.assertIn("postal_city", address_sql)
        self.assertIn("postcode", address_sql)
        self.assertIn("address_levels", address_sql)
        self.assertIn("unit", address_sql)
        self.assertNotIn("ORDER BY id", address_sql)
        building_sql = bbox_calls[2][0]
        self.assertIn("theme=buildings/type=building/*", building_sql)
        self.assertIn("id, subtype, class", building_sql)
        self.assertIn("height, num_floors", building_sql)
        self.assertNotIn("class IN", building_sql)
        self.assertNotIn("ORDER BY id", building_sql)

    def test_fema_download_paginates_complete_real_polygons(self):
        pages = {
            0: [
                {
                    "properties": {"BUILD_ID": "one", "PRIM_OCC": "Single Family Dwelling"},
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]],
                    },
                },
                {
                    "properties": {"BUILD_ID": "two", "PRIM_OCC": "Commercial"},
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [[[1, 1], [2, 1], [2, 2], [1, 1]]],
                    },
                },
            ],
            2: [
                {
                    "properties": {"BUILD_ID": 3, "PRIM_OCC": "Single Family Dwelling"},
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [[[2, 2], [3, 2], [3, 3], [2, 2]]],
                    },
                }
            ],
        }
        offsets = []

        class Response:
            def __init__(self, payload):
                self.payload = payload

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self):
                return json.dumps({"features": self.payload}).encode()

        def open_url(request, timeout):
            self.assertEqual(timeout, 30)
            query = parse_qs(urlparse(request.full_url).query)
            self.assertEqual(query["resultRecordCount"], ["2"])
            self.assertEqual(
                query["outFields"],
                ["BUILD_ID,PRIM_OCC,OUTBLDG,SOURCE,PROD_DATE,IMAGE_DATE"],
            )
            offset = int(query["resultOffset"][0])
            offsets.append(offset)
            return Response(pages[offset])

        with patch.object(importer_module, "FEMA_PAGE_SIZE", 2):
            result = download_fema_features(0, 0, 1, open_url=open_url)

        self.assertEqual(offsets, [0, 2])
        self.assertEqual([item["id"] for item in result], ["one", "two", "3"])

    def test_fema_download_skips_malformed_features(self):
        ring = [[0, 0], [1, 0], [1, 1], [0, 0]]
        polygon = {"type": "Polygon", "coordinates": [ring]}

        def feature(geometry=polygon, **properties):
            return {"properties": {"BUILD_ID": "bad", **properties}, "geometry": geometry}

        features = [
            None,
            {"properties": None, "geometry": polygon},
            feature(BUILD_ID=None),
            feature(BUILD_ID=" "),
            feature(BUILD_ID=["bad"]),
            feature(None),
            feature({"type": ["Polygon"], "coordinates": [ring]}),
            feature({"type": "Polygon", "coordinates": None}),
            feature({"type": "Polygon", "coordinates": [[]]}),
            feature({"type": "Polygon", "coordinates": [ring[:3]]}),
            feature({"type": "Polygon", "coordinates": [[[0, 0, 5], *ring[1:]]]}),
            feature({"type": "MultiPolygon", "coordinates": [[[[0, None]]]]}),
            feature(BUILD_ID="good", SOURCE=7, PROD_DATE="soon", IMAGE_DATE=1e30),
        ]
        body = json.dumps({"features": features}).encode()

        result = download_fema_features(
            0, 0, 1, open_url=lambda *_args, **_kwargs: BytesIO(body)
        )

        self.assertEqual([item["id"] for item in result], ["good"])
        self.assertIsNone(result[0]["properties"]["SOURCE"])
        self.assertIsNone(importer_module._iso_date("soon"))
        self.assertIsNone(importer_module._iso_date("2026-01-01"))
        self.assertIsNone(importer_module._iso_date(1e30))

    def test_cli_parses_arguments_and_prints_one_json_object(self):
        output = StringIO()
        diagnostics = StringIO()

        def download(longitude, latitude, radius_miles, release):
            self.assertEqual((longitude, latitude, radius_miles), (-117.1274, 33.5107, 1))
            self.assertEqual(release, TEST_RELEASE)
            return (
                [
                    road(
                        "road-1",
                        "residential",
                        "Main Street",
                        [[-117.13, 33.51], [-117.12, 33.51]],
                    )
                ],
                [],
                [
                    building(
                        "building-1",
                        "commercial",
                        [
                            [-117.13, 33.51],
                            [-117.1299, 33.51],
                            [-117.1299, 33.5101],
                            [-117.13, 33.51],
                        ],
                    )
                ],
                [],
            )

        with redirect_stdout(output), redirect_stderr(diagnostics):
            main(
                [
                    "--longitude",
                    "-117.1274",
                    "--latitude",
                    "33.5107",
                    "--radius-miles",
                    "1",
                ],
                download=download,
                download_fema=lambda *_: [],
                select=select_test_source,
            )

        parsed = json.loads(output.getvalue())
        self.assertEqual(parsed["release"], TEST_RELEASE)
        self.assertEqual(parsed["schemaVersion"], "2.0.0")
        self.assertEqual(parsed["center"], [-117.1274, 33.5107])
        self.assertEqual(parsed["radiusMiles"], 1)
        self.assertEqual(parsed["normalizerVersion"], 12)
        self.assertEqual(parsed["buildingMode"], "overture_only")
        self.assertEqual(
            [(item["source"], item["sourceId"]) for item in parsed["mapBuildings"]],
            [("overture", "building-1")],
        )
        self.assertEqual(parsed["quality"], {
            "totalAddresses": 0,
            "assignedAddresses": 0,
            "spatiallyAssignedAddresses": 0,
            "inferredRoads": 0,
            "unmatchedAddresses": 0,
            "unresolvedClusters": 0,
            "totalResidentialBuildings": 0,
            "fallbackBuildings": 0,
            "unmatchedResidentialBuildings": 0,
            "populatedUnnamedRoads": 0,
            "buildingAddressDisagreements": 0,
            "warnings": ["No usable address points were available for this territory."],
        })
        self.assertEqual(parsed["segments"][0]["id"], "overture:road-1:0")
        self.assertEqual(output.getvalue().count("\n"), 1)
        self.assertIn("STREETLIGHT_STAGE:downloading_streets", diagnostics.getvalue())
        self.assertIn("STREETLIGHT_STAGE:matching", diagnostics.getvalue())
        self.assertIn("STREETLIGHT_STAGE:preparing", diagnostics.getvalue())

    def test_cli_uses_overture_only_when_fema_service_is_unavailable(self):
        def respond(payload):
            return lambda *_args, **_kwargs: BytesIO(json.dumps(payload).encode())

        cases = {
            "connection": (Mock(side_effect=OSError("secret text")), "OSError"),
            "status": (
                Mock(side_effect=HTTPError("url", 503, "secret text", {}, None)),
                "HTTP 503",
            ),
            "truncated": (
                Mock(side_effect=IncompleteRead(b"secret text")),
                "IncompleteRead",
            ),
            "not JSON": (lambda *_args, **_kwargs: BytesIO(b"secret text"), "JSONDecodeError"),
            "not an object": (respond(["secret text"]), "ValueError"),
            "null features": (respond({"features": None}), "ValueError"),
            "service error": (
                respond({"error": {"message": "secret text"}, "features": []}),
                "ValueError",
            ),
        }
        for name, (open_url, detail) in cases.items():
            output, diagnostics = StringIO(), StringIO()
            with (
                self.subTest(name),
                redirect_stdout(output),
                redirect_stderr(diagnostics),
            ):
                status = main(
                    ["--longitude", "0", "--latitude", "0", "--radius-miles", "1"],
                    download=lambda *_: (
                        [],
                        [],
                        [building("building-1", "house", box(0, 0))],
                        [],
                    ),
                    download_fema=lambda *args: download_fema_features(
                        *args, open_url=open_url
                    ),
                    select=select_test_source,
                )
                self.assertEqual(status, 0)
                parsed = json.loads(output.getvalue())
                self.assertEqual(parsed["buildingMode"], "overture_only")
                self.assertEqual(
                    [(item["source"], item["sourceId"]) for item in parsed["mapBuildings"]],
                    [("overture", "building-1")],
                )
                self.assertIn(
                    f"FEMA USA Structures unavailable: {detail}\n", diagnostics.getvalue()
                )
                self.assertNotIn("secret text", diagnostics.getvalue())

    def test_cli_rejects_nonpositive_radius_before_downloading(self):
        with redirect_stderr(StringIO()):
            with self.assertRaises(SystemExit):
                main(
                    [
                        "--longitude",
                        "-117.1274",
                        "--latitude",
                        "33.5107",
                        "--radius-miles",
                        "0",
                    ],
                    download=lambda *_: self.fail("download should not run"),
                    select=lambda: self.fail("selection should not run"),
                )


STAC_URL = "https://stac.overturemaps.org"


def stac_catalog(*releases):
    return {
        "links": [
            {"rel": "self", "href": f"{STAC_URL}/catalog.json"},
            *(
                {"rel": "child", "href": f"{STAC_URL}/{release}/catalog.json"}
                for release in releases
            ),
        ]
    }


def stac_release(release, schema_version="2.0.0"):
    return {
        "id": release,
        "release:version": release,
        "schema:version": schema_version,
    }


class FakeResponse:
    def __init__(self, body, length=0):
        self._body = BytesIO(body)
        self.length = length

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return None

    def read1(self, size):
        return self._body.read(size)


class FakeStac:
    """Serve metadata by URL; raise values that are exceptions."""

    def __init__(self, releases, catalog=None):
        self.requests = []
        self._pages = {
            f"{STAC_URL}/catalog.json": catalog or stac_catalog(*releases),
            **{
                f"{STAC_URL}/{release}/catalog.json": metadata
                for release, metadata in releases.items()
            },
        }

    def __call__(self, request, timeout):
        self.requests.append(request.full_url)
        page = self._pages[request.full_url]
        if isinstance(page, Exception):
            raise page
        if isinstance(page, FakeResponse):
            return page
        return FakeResponse(json.dumps(page).encode())


# DuckDB is not installed for the offline suite, so classification uses class names.
class IOException(Exception):
    pass


class BinderException(Exception):
    pass


class HTTPException(IOException):
    def __init__(self, status_code):
        super().__init__("provider text with -117.1 33.5")
        self.status_code = status_code


class FakeSourceConnection:
    """Answer preflight SQL; `faults` maps (release, dataset) to a fault."""

    def __init__(self, faults=None):
        self.faults = faults or {}
        self.sql = []

    def cursor(self):
        return self

    def interrupt(self):
        pass

    def close(self):
        pass

    def execute(self, sql, parameters=None):
        self.sql.append(sql)
        release = re.search(r"release/([^/]+)/", sql)[1]
        dataset = next(
            item
            for item in importer_module.CONSUMED_TYPES
            if item.split("/")[0] in sql
        )
        fault = self.faults.get((release, dataset))
        if isinstance(fault, Exception):
            raise fault
        if "glob(" in sql:
            path = importer_module._dataset_path(release, dataset).replace("*", "x")
            row = (None if fault == "missing" else path,)
            return Mock(fetchone=lambda: row)
        if sql.startswith("DESCRIBE"):
            fields = importer_module.CONSUMED_TYPES[dataset]
            rows = [
                (field, "BLOB" if fault == field else sorted(accepted)[0])
                for field, accepted in fields.items()
            ]
            return Mock(fetchall=lambda: rows)
        point = '{"type":"Point","coordinates":[0,0]}'
        rows = {
            importer_module.SEGMENT_DATASET: [("r", None, "residential", [], point)],
            importer_module.ADDRESS_DATASET: [
                ("a", "1", "Oak", None, None, None, [], point)
            ],
            importer_module.BUILDING_DATASET: [("b", None, None, None, None, point)],
            importer_module.LAND_USE_DATASET: [],
        }[dataset]
        return Mock(fetchall=lambda: [] if fault == "empty" else rows)


class SourceSelectionTest(TestCase):
    NEW = "2026-11-18.0"
    OLD = "2026-10-21.0"

    def select(self, releases, faults=None, catalog=None):
        self.stac = FakeStac(releases, catalog)
        self.connection = FakeSourceConnection(faults)
        self.diagnostics = StringIO()
        with redirect_stderr(self.diagnostics):
            return select_source(open_url=self.stac, connection=self.connection)

    def both(self, **overrides):
        return {
            release: overrides.get(key, stac_release(release))
            for key, release in (("new", self.NEW), ("old", self.OLD))
        }

    def test_selects_the_newest_release_and_checks_all_production_projections(self):
        source, skipped = self.select(
            {
                self.OLD: stac_release(self.OLD),
                "2026-11-18.2": stac_release("2026-11-18.2"),
                "2026-11-18.10": stac_release("2026-11-18.10", "v2.3.1"),
            }
        )

        self.assertEqual(source, OvertureSource("2026-11-18.10", "2.3.1"))
        self.assertEqual(skipped, [])
        self.assertEqual(
            self.diagnostics.getvalue(), "STREETLIGHT_SOURCE:2026-11-18.10:2.3.1\n"
        )
        self.assertEqual(
            self.stac.requests,
            [f"{STAC_URL}/catalog.json", f"{STAC_URL}/2026-11-18.10/catalog.json"],
        )
        samples = [sql for sql in self.connection.sql if "LIMIT 1" in sql]
        self.assertEqual(len(samples), 4)
        self.assertTrue(all("ST_AsGeoJSON(geometry)" in sql for sql in samples))

    def test_ignores_untrusted_and_malformed_release_links(self):
        catalog = stac_catalog(
            self.OLD, "2026-13-01.0", "2026-11-18", "2026-11-18.01", "../2026-11-18.0"
        )
        catalog["latest"] = "2099-01-01.0"
        catalog["links"] += [
            None,
            {"rel": "child", "href": 1},
            {"rel": "child", "href": f"https://example.com/{self.NEW}/catalog.json"},
            {"rel": "next", "href": f"{STAC_URL}/{self.NEW}/catalog.json"},
            {"rel": "child", "href": f"//example.com/{self.NEW}/catalog.json"},
            {"rel": "child", "href": f"{STAC_URL}/./{self.NEW}/catalog.json"},
            {"rel": "child", "href": f"../{self.NEW}/catalog.json"},
            {"rel": "child", "href": f"./{self.NEW}/catalog.json?x"},
        ]

        source, _ = self.select(self.both(), catalog=catalog)

        self.assertEqual(source.release, self.OLD)

    def test_accepts_documented_relative_release_links_on_the_trusted_host(self):
        catalog = stac_catalog(self.OLD)
        catalog["links"].append({"rel": "child", "href": f"./{self.NEW}/catalog.json"})

        source, _ = self.select(self.both(), catalog=catalog)

        self.assertEqual(source.release, self.NEW)
        self.assertEqual(self.stac.requests[1], f"{STAC_URL}/{self.NEW}/catalog.json")

    def test_rejects_releases_older_than_the_typescript_boundary_accepts(self):
        older = "2026-10-20.9"
        _, skipped = self.select(
            {
                self.NEW: stac_release(self.NEW, "3.0.0"),
                self.OLD: stac_release(self.OLD),
                older: stac_release(older),
            }
        )
        self.assertEqual(len(skipped), 1)

        with self.assertRaises(SourceError) as raised:
            self.select({older: stac_release(older)})
        self.assertEqual(raised.exception.kind, "unavailable")
        self.assertEqual(self.stac.requests, [f"{STAC_URL}/catalog.json"])

    def test_falls_back_only_from_incompatible_or_missing_releases(self):
        segment = importer_module.SEGMENT_DATASET
        land_use = importer_module.LAND_USE_DATASET
        cases = {
            "v3 schema": ("incompatible", {"new": stac_release(self.NEW, "3.0.0")}, None),
            "prerelease": (
                "incompatible",
                {"new": stac_release(self.NEW, "2.1.0-beta")},
                None,
            ),
            "mismatched metadata": ("incompatible", {"new": stac_release(self.OLD)}, None),
            "expired metadata": (
                "unavailable",
                {"new": HTTPError("url", 404, "gone", {}, None)},
                None,
            ),
            "field type": ("incompatible", {}, {(self.NEW, segment): "connectors[1].at"}),
            "field removed": (
                "incompatible",
                {},
                {(self.NEW, land_use): BinderException("provider text")},
            ),
            "no usable rows": ("incompatible", {}, {(self.NEW, segment): "empty"}),
            "no files": ("unavailable", {}, {(self.NEW, land_use): "missing"}),
            "data gone": ("unavailable", {}, {(self.NEW, segment): HTTPException(404)}),
        }
        for name, (kind, metadata, faults) in cases.items():
            with self.subTest(name):
                source, skipped = self.select(self.both(**metadata), faults)
                self.assertEqual(source.release, self.OLD)
                self.assertEqual([error.kind for error in skipped], [kind])
                diagnostics = self.diagnostics.getvalue()
                self.assertIn(f"WARNING: skipped Overture {self.NEW} ({kind})", diagnostics)
                self.assertNotIn("provider text", diagnostics)

    def test_transient_failures_never_fall_back_to_an_older_release(self):
        segment = importer_module.SEGMENT_DATASET
        cases = {
            "metadata outage": ({"new": HTTPError("url", 503, "busy", {}, None)}, None),
            "metadata timeout": ({"new": TimeoutError("slow")}, None),
            "metadata truncated": ({"new": FakeResponse(b"{", length=9)}, None),
            "data throttled": ({}, {(self.NEW, segment): HTTPException(503)}),
            "data connection": ({}, {(self.NEW, segment): IOException("reset")}),
        }
        for name, (metadata, faults) in cases.items():
            with self.subTest(name), self.assertRaises(SourceError) as raised:
                self.select(self.both(**metadata), faults)
            self.assertEqual(raised.exception.kind, "transient")
            self.assertNotIn("STREETLIGHT_SOURCE", self.diagnostics.getvalue())

    def test_deadline_interrupts_running_preflight_queries(self):
        interrupted = Event()

        class InterruptException(Exception):
            pass

        class SlowConnection(FakeSourceConnection):
            def interrupt(self):
                interrupted.set()

            def execute(self, sql, parameters=None):
                if not interrupted.wait(10):
                    raise AssertionError("the deadline did not interrupt the query")
                raise InterruptException("INTERRUPT Error")

        with self.assertRaises(SourceError) as raised:
            importer_module._preflight_release(SlowConnection(), self.NEW, 0)
        self.assertEqual(raised.exception.kind, "transient")

    def test_bounds_fallback_and_metadata(self):
        releases = [f"2027-0{month}-18.0" for month in range(1, 7)]
        with self.assertRaises(SourceError) as raised:
            self.select({item: stac_release(item, "1.9.0") for item in releases})
        self.assertEqual(raised.exception.kind, "incompatible")
        self.assertEqual(
            len(self.stac.requests), 1 + importer_module.MAX_RELEASE_CANDIDATES
        )

        for name, catalog, kind in (
            ("no releases", stac_catalog(), "unavailable"),
            ("no links", {"id": "x"}, "incompatible"),
            ("not JSON", FakeResponse(b"<html>"), "incompatible"),
            ("not an object", FakeResponse(b"[]"), "incompatible"),
            (
                "too large",
                FakeResponse(b" " * (importer_module.MAX_SOURCE_METADATA_BYTES + 1)),
                "incompatible",
            ),
            ("redirect", HTTPError("url", 302, "moved", {}, None), "unavailable"),
        ):
            with self.subTest(name), self.assertRaises(SourceError) as raised:
                self.select({}, catalog=catalog)
            self.assertEqual(raised.exception.kind, kind)

    def test_cli_reports_sanitized_terminal_source_failures(self):
        def fail_select():
            raise SourceError("unavailable", "no releases")

        def fail_download(*_):
            raise HTTPException(503)

        for select, download, kind in (
            (fail_select, lambda *_: self.fail("download should not run"), "unavailable"),
            (select_test_source, fail_download, "transient"),
        ):
            output, diagnostics = StringIO(), StringIO()
            with (
                self.subTest(kind),
                redirect_stdout(output),
                redirect_stderr(diagnostics),
            ):
                status = main(
                    ["--longitude", "0", "--latitude", "0", "--radius-miles", "1"],
                    download=download,
                    download_fema=lambda *_: [],
                    select=select,
                )
            self.assertEqual(status, 1)
            self.assertEqual(output.getvalue(), "")
            lines = diagnostics.getvalue().splitlines()
            self.assertEqual(lines.count(f"STREETLIGHT_ERROR:{kind}"), 1)
            self.assertNotIn("provider text", diagnostics.getvalue())

    def check(self, select, today=date(2026, 11, 1)):
        output = StringIO()
        with redirect_stdout(output), redirect_stderr(StringIO()):
            status = importer_module.check_source(select, today)
        return status, output.getvalue()

    def test_check_source_reports_age_expiry_and_risk(self):
        status, report = self.check(select_test_source)
        self.assertEqual(status, 0)
        self.assertIn("Age: 11 days", report)
        self.assertIn("2026-12-20 (49 days left)", report)

        self.assertEqual(self.check(select_test_source, date(2026, 12, 4))[0], 0)
        status, report = self.check(select_test_source, date(2026, 12, 5))
        self.assertEqual(status, 1)
        self.assertIn("at least 45 days old", report)
        self.assertIn("already passed", self.check(select_test_source, date(2027, 1, 1))[1])

        status, report = self.check(
            lambda: (TEST_SOURCE, [SourceError("incompatible", "schema version")])
        )
        self.assertEqual(status, 1)
        self.assertIn("newer release incompatible", report)
        self.assertIn("older fallback release", report)

        status, report = self.check(Mock(side_effect=SourceError("transient", "down")))
        self.assertEqual(status, 1)
        self.assertIn("AT RISK", report)

    def test_check_source_cli_rejects_a_territory(self):
        with redirect_stdout(StringIO()), redirect_stderr(StringIO()):
            with self.assertRaises(SystemExit):
                main(["--check-source", "--latitude", "0"], select=select_test_source)
            with self.assertRaises(SystemExit):
                main(["--latitude", "0"], select=select_test_source)

    def test_benchmark_selects_once_and_records_the_source(self):
        output = StringIO()
        select = Mock(side_effect=select_test_source)
        result = {"benchmark": {"classification": "high_confidence"}}
        with (
            patch.object(benchmark_module, "select_source", select),
            patch.object(benchmark_module, "run_area", return_value=result) as run_area,
            patch.object(
                benchmark_module, "run_building_audit", return_value={"passed": True}
            ),
            redirect_stdout(output),
        ):
            self.assertTrue(benchmark_module.main([]))
        select.assert_called_once_with()
        self.assertTrue(
            all(call.args[1] == TEST_SOURCE for call in run_area.call_args_list)
        )
        report = json.loads(output.getvalue())
        self.assertEqual(
            (report["release"], report["schemaVersion"]), (TEST_RELEASE, "2.0.0")
        )
