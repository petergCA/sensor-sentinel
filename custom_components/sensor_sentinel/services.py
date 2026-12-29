"""Services that back the card's one-click actions (PRD §4a)."""

from __future__ import annotations

import time
import voluptuous as vol

from homeassistant.core import (
    HomeAssistant,
    ServiceCall,
    ServiceResponse,
    SupportsResponse,
)
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.service import async_register_admin_service

from .const import CONF_EXCLUDED_ENTITIES, DATA_MANAGER, DOMAIN

SERVICE_SNOOZE = "snooze"
SERVICE_UNSNOOZE = "unsnooze"
SERVICE_EXCLUDE = "exclude"
SERVICE_EXPLAIN = "explain"

_SNOOZE_SCHEMA = vol.Schema(
    {
        vol.Required("entity_id"): cv.entity_ids,
        vol.Optional("minutes", default=60): vol.All(int, vol.Range(min=1, max=20160)),
    }
)
_ENTITY_SCHEMA = vol.Schema({vol.Required("entity_id"): cv.entity_id})
# snooze / unsnooze / exclude take one entity or several (a whole device).
_ENTITIES_SCHEMA = vol.Schema({vol.Required("entity_id"): cv.entity_ids})


def _coordinator(hass: HomeAssistant):
    """Return the single instance's coordinator (or None)."""
    for data in hass.data.get(DOMAIN, {}).values():
        return data[DATA_MANAGER]
    return None


async def async_register_services(hass: HomeAssistant) -> None:
    """Register domain services once."""

    async def snooze(call: ServiceCall) -> None:
        coordinator = _coordinator(hass)
        if coordinator:
            until = time.time() + call.data["minutes"] * 60
            for entity_id in call.data["entity_id"]:
                coordinator.async_snooze(entity_id, until)

    async def unsnooze(call: ServiceCall) -> None:
        coordinator = _coordinator(hass)
        if coordinator:
            for entity_id in call.data["entity_id"]:
                coordinator.async_unsnooze(entity_id)

    async def exclude(call: ServiceCall) -> None:
        coordinator = _coordinator(hass)
        if not coordinator:
            return
        current = list(coordinator.entry.options.get(CONF_EXCLUDED_ENTITIES, []))
        new = [e for e in dict.fromkeys(call.data["entity_id"]) if e not in current]
        if new:
            # One options update for the lot: each update reseeds.
            current.extend(new)
            hass.config_entries.async_update_entry(
                coordinator.entry,
                options={**coordinator.entry.options, CONF_EXCLUDED_ENTITIES: current},
            )

    async def explain(call: ServiceCall) -> ServiceResponse:
        coordinator = _coordinator(hass)
        if not coordinator:
            return {"result": "unavailable", "detail": "integration not loaded"}
        return coordinator.explain(call.data["entity_id"])

    hass.services.async_register(DOMAIN, SERVICE_SNOOZE, snooze, _SNOOZE_SCHEMA)
    hass.services.async_register(DOMAIN, SERVICE_UNSNOOZE, unsnooze, _ENTITIES_SCHEMA)
    # Exclusions are permanent config-entry options, which only an admin may
    # change through Configure; the service must not be a way around that.
    async_register_admin_service(
        hass, DOMAIN, SERVICE_EXCLUDE, exclude, _ENTITIES_SCHEMA
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_EXPLAIN,
        explain,
        _ENTITY_SCHEMA,
        supports_response=SupportsResponse.ONLY,
    )


def async_unregister_services(hass: HomeAssistant) -> None:
    for service in (SERVICE_SNOOZE, SERVICE_UNSNOOZE, SERVICE_EXCLUDE, SERVICE_EXPLAIN):
        hass.services.async_remove(DOMAIN, service)
