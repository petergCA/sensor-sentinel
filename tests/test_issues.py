"""Issues: things to fix, not entities.

Peter, 12/15: "I see 22 unavailable, but it's 22 entities on 1 integration,
or 4 entities on 1 device." The issue count is the number of things you would
actually go and fix: one per down device, one per integration with nothing
working, one per down entity that has no device.
"""

from __future__ import annotations

from datetime import timedelta

from unittest.mock import patch

import pytest
from homeassistant.core import Context
from homeassistant.exceptions import Unauthorized

from homeassistant.helpers import device_registry as dr, entity_registry as er
from homeassistant.util import dt as dt_util
from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_fire_time_changed,
)

from custom_components.sensor_sentinel.const import (
    CONF_EXCLUDED_ENTITIES,
    CONF_GRACE_PERIOD,
    CONF_STARTUP_GRACE,
    DATA_MANAGER,
    DOMAIN,
)
from custom_components.sensor_sentinel.coordinator import SentinelCoordinator
from custom_components.sensor_sentinel.sensor import (
    SentinelCountSensor,
    SentinelIssuesSensor,
)
from custom_components.sensor_sentinel.services import async_register_services

_BASE = {CONF_STARTUP_GRACE: 0, CONF_GRACE_PERIOD: 0}


def _entry(hass, domain: str, title: str) -> MockConfigEntry:
    entry = MockConfigEntry(domain=domain, title=title)
    entry.add_to_hass(hass)
    return entry


def _device(hass, entry, slug: str, n: int) -> list[str]:
    device = dr.async_get(hass).async_get_or_create(
        config_entry_id=entry.entry_id,
        identifiers={(entry.domain, slug)},
        name=slug.replace("_", " ").title(),
    )
    reg = er.async_get(hass)
    ids = []
    for i in range(n):
        eid = reg.async_get_or_create(
            "switch", entry.domain, f"{slug}-{i}", device_id=device.id,
            config_entry=entry, suggested_object_id=f"{slug}_{i}",
        ).entity_id
        hass.states.async_set(eid, "on")
        ids.append(eid)
    return ids


def _loose(hass, entry, slug: str) -> str:
    """An entity with no device, like a template or cloud sensor."""
    eid = er.async_get(hass).async_get_or_create(
        "sensor", entry.domain, slug, config_entry=entry, suggested_object_id=slug,
    ).entity_id
    hass.states.async_set(eid, "12")
    return eid


async def _start(hass, options: dict) -> SentinelCoordinator:
    entry = MockConfigEntry(domain=DOMAIN, options=options)
    entry.add_to_hass(hass)
    coordinator = SentinelCoordinator(hass, entry)
    await coordinator.async_start()
    await hass.async_block_till_done()
    return coordinator


async def _stop(hass, coordinator) -> None:
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=20))
    await hass.async_block_till_done()
    await coordinator.async_shutdown()


async def _down(hass, ids: list[str]) -> None:
    for eid in ids:
        hass.states.async_set(eid, "unavailable")
    await hass.async_block_till_done()
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=1))
    await hass.async_block_till_done()


async def test_a_device_is_one_issue(hass):
    sonos = _entry(hass, "sonos", "Sonos")
    garage = _device(hass, sonos, "garage", 4)
    _device(hass, sonos, "kitchen", 2)  # still working, so Sonos isn't down
    coordinator = await _start(hass, _BASE)
    await _down(hass, garage)

    snap = coordinator._build_snapshot()
    assert snap.count == 4
    assert snap.issues == 1
    assert snap.issue_breakdown == {"integrations": 0, "devices": 1, "entities": 0}
    assert {snap.issue_of[e][1] for e in garage} == {"Garage"}
    await _stop(hass, coordinator)


async def test_an_integration_with_nothing_working_is_one_issue(hass):
    onkyo = _entry(hass, "onkyo", "TX-NR6050")
    ids = _device(hass, onkyo, "main_zone", 3) + _device(hass, onkyo, "zone_2", 3)
    ids.append(_loose(hass, onkyo, "onkyo_volume"))
    coordinator = await _start(hass, _BASE)
    await _down(hass, ids)

    snap = coordinator._build_snapshot()
    assert snap.count == 7
    assert snap.issues == 1
    assert snap.issue_breakdown == {"integrations": 1, "devices": 0, "entities": 0}
    assert {snap.issue_of[e] for e in ids} == {
        (f"integration:{onkyo.entry_id}", "TX-NR6050")
    }

    # One entity comes back: now it's two devices and a loose entity.
    hass.states.async_set(ids[0], "on")
    await hass.async_block_till_done()
    snap = coordinator._build_snapshot()
    assert snap.issues == 3
    assert snap.issue_breakdown == {"integrations": 0, "devices": 2, "entities": 1}
    await _stop(hass, coordinator)


async def test_disabled_entities_dont_keep_an_integration_alive(hass):
    hub = _entry(hass, "hub", "Hub")
    ids = _device(hass, hub, "bridge", 2)
    spare = _device(hass, hub, "spare", 1)[0]
    er.async_get(hass).async_update_entity(
        spare, disabled_by=er.RegistryEntryDisabler.USER
    )
    await hass.async_block_till_done()
    coordinator = await _start(hass, _BASE)
    await _down(hass, ids)
    assert coordinator._build_snapshot().issue_breakdown["integrations"] == 1
    await _stop(hass, coordinator)


async def test_loose_entities_count_individually(hass):
    cloud = _entry(hass, "cloudy", "Cloudy")
    a, b = _loose(hass, cloud, "a"), _loose(hass, cloud, "b")
    _loose(hass, cloud, "fine")
    coordinator = await _start(hass, _BASE)
    await _down(hass, [a, b])
    snap = coordinator._build_snapshot()
    assert snap.issues == 2
    assert snap.issue_breakdown == {"integrations": 0, "devices": 0, "entities": 2}
    await _stop(hass, coordinator)


async def test_issues_reach_the_sensors_and_the_full_list(hass):
    sonos = _entry(hass, "sonos", "Sonos")
    garage = _device(hass, sonos, "garage", 2)
    _device(hass, sonos, "kitchen", 1)
    coordinator = await _start(hass, _BASE)
    await _down(hass, garage)
    coordinator.data = coordinator._build_snapshot()

    issues = SentinelIssuesSensor(coordinator)
    assert issues.entity_id == "sensor.sentinel_issues"
    assert issues.native_value == 1
    assert issues.extra_state_attributes == {
        "integrations": 0, "devices": 1, "entities": 0, "entities_down": 2,
    }
    count = SentinelCountSensor(coordinator)
    assert count.native_value == 2  # unchanged meaning: entities
    attrs = count.extra_state_attributes
    assert attrs["issues"] == 1
    rows = attrs["entities"]
    assert {r["issue_name"] for r in rows} == {"Garage"}
    assert len({r["issue"] for r in rows}) == 1
    assert {r["issue"] for r in coordinator.all_incidents()} == {rows[0]["issue"]}
    await _stop(hass, coordinator)


async def _with_services(hass, n: int):
    sonos = _entry(hass, "sonos", "Sonos")
    garage = _device(hass, sonos, "garage", n)
    _device(hass, sonos, "kitchen", 1)
    coordinator = await _start(hass, _BASE)
    hass.data[DOMAIN] = {coordinator.entry.entry_id: {DATA_MANAGER: coordinator}}
    await async_register_services(hass)
    await _down(hass, garage)
    return coordinator, garage


async def test_device_wide_snooze_and_exclude(hass):
    coordinator, garage = await _with_services(hass, 3)
    await hass.services.async_call(
        DOMAIN, "snooze", {"entity_id": garage[:2], "minutes": 60}, blocking=True
    )
    await hass.async_block_till_done()
    assert list(coordinator._down) == [garage[2]]

    real = hass.config_entries.async_update_entry
    with patch.object(
        hass.config_entries, "async_update_entry", side_effect=real
    ) as update:
        await hass.services.async_call(
            DOMAIN, "exclude", {"entity_id": garage + [garage[0]]}, blocking=True
        )
    assert update.call_count == 1  # one options write (one reseed) for the lot
    assert coordinator.entry.options[CONF_EXCLUDED_ENTITIES] == garage
    await _stop(hass, coordinator)


async def test_services_still_take_a_single_entity(hass):
    coordinator, garage = await _with_services(hass, 1)
    await hass.services.async_call(
        DOMAIN, "snooze", {"entity_id": garage[0], "minutes": 15}, blocking=True
    )
    await hass.async_block_till_done()
    assert coordinator._down == {}
    await _stop(hass, coordinator)


async def test_stale_incidents_dont_count_but_keep_their_issue(hass):
    sonos = _entry(hass, "sonos", "Sonos")
    garage = _device(hass, sonos, "garage", 2)
    attic = _device(hass, sonos, "attic", 1)
    _device(hass, sonos, "kitchen", 1)
    coordinator = await _start(hass, _BASE)
    await _down(hass, garage + attic)
    coordinator._down[attic[0]].stale = True  # retired from the count

    snap = coordinator._build_snapshot()
    assert snap.count == 2
    assert snap.issues == 1
    assert snap.issue_of[attic[0]][1] == "Attic"  # still grouped on the card
    await _stop(hass, coordinator)


async def test_exclude_is_admin_only(hass, hass_read_only_user, hass_admin_user):
    """Exclusions are permanent options; Configure is admin-only, so the
    service must be too (catalog review, 12/28). Snooze stays open: it's
    temporary and changes no configuration."""
    coordinator, garage = await _with_services(hass, 2)
    with pytest.raises(Unauthorized):
        await hass.services.async_call(
            DOMAIN, "exclude", {"entity_id": garage[0]}, blocking=True,
            context=Context(user_id=hass_read_only_user.id),
        )
    assert CONF_EXCLUDED_ENTITIES not in coordinator.entry.options

    await hass.services.async_call(
        DOMAIN, "exclude", {"entity_id": garage[0]}, blocking=True,
        context=Context(user_id=hass_admin_user.id),
    )
    assert coordinator.entry.options[CONF_EXCLUDED_ENTITIES] == [garage[0]]

    await hass.services.async_call(
        DOMAIN, "snooze", {"entity_id": garage[1], "minutes": 15}, blocking=True,
        context=Context(user_id=hass_read_only_user.id),
    )
    await _stop(hass, coordinator)


def test_card_version_matches_manifest():
    """The card's console banner said v0.7.10 for months; keep it honest."""
    import json
    import re
    from pathlib import Path

    root = Path(__file__).parent.parent / "custom_components" / "sensor_sentinel"
    manifest = json.loads((root / "manifest.json").read_text())
    card = (root / "www" / "sensor-sentinel-card.js").read_text()
    assert re.search(r'const CARD_VERSION = "([^"]+)"', card)[1] == manifest["version"]
