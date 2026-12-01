---
title: Hardware and features
parent: Good to know
nav_order: 1
---

# Hardware and features
{: .no_toc }

Which hardware, account and settings unlock which feature.
{: .fs-6 .fw-300 }

---

The app detects your hardware by itself and only shows what your system supports. When something changes, for example after an installer adds CT clamps, capabilities are **added or removed automatically**, with no need to re-add devices.

## At a glance

| Feature | Needs | Device |
|:--|:--|:--|
| Solar power, energy, energy today | Any Envoy / IQ Gateway | [Solar](../devices/solar.md) |
| **Live** solar power | Production CT clamps (metered gateway) | [Solar](../devices/solar.md#where-does-solar-power-come-from) |
| Production on/off | Installer/DIY account | [Solar](../devices/solar.md#controls) |
| Production limiting and zero export | Installer/DIY account, metered gateway, gateway that supports limits | [Production control](production-control.md) |
| Solar power per phase | 3-phase, production meter, *Per-phase values* setting | [Solar](../devices/solar.md#measurements) |
| Wi-Fi signal | Gateway connected over Wi-Fi | [Solar](../devices/solar.md#measurements) |
| Grid import/export | Consumption CT clamps | [Grid](../devices/grid.md) |
| Home consumption | Consumption CT clamps that measure total consumption | [Grid](../devices/grid.md#home-consumption) |
| Grid power and voltage per phase | 3-phase, *Per-phase values* setting | [Grid](../devices/grid.md#per-phase-values) |
| Off-grid detection | IQ System Controller or IQ Meter Collar | [Off-grid detection](off-grid.md) |
| Battery power, level and energy | IQ Battery | [Battery](../devices/battery.md) |
| Per-panel power and health alerts | Any Envoy / IQ Gateway | [Solar inverters](../devices/inverters.md) |
| Energy flow and distribution widgets | Solar, Grid or Battery device (or other brands via Flows) | [Widgets](../widgets.md) |

## Terms

**Envoy / IQ Gateway**
: The Enphase box that collects data from the microinverters, meters and batteries. The app talks to it over your local network.

**CT clamps**
: Current sensors around the electrical cables, installed by your installer. *Production* CTs measure the solar output; *consumption* CTs measure the grid connection and/or the house.

**Metered gateway**
: A gateway with active production CT clamps. It gives live solar values, responds faster to commands and supports production limiting. The [Solar](../devices/solar.md#status-values) device shows whether yours is.

**Installer / DIY account**
: An Enphase account with maintainer rights. Needed to control production. An owner account is read-only.

**IQ System Controller / IQ Meter Collar**
: Devices that disconnect the house from the grid during an outage so it can run on batteries. They report whether the house is on-grid or off-grid.

## Not supported

- **Battery control** (charge/discharge, battery modes): the app only monitors the battery.
- **Enphase EV Charger** (IQ EV Charger): Enphase offers no local access to the charger. Support will only come if Enphase opens up access.
- **Homey Cloud**: the app needs Homey Pro, because it connects to the gateway over the local network.
- **Enphase cloud data**: all data comes from the gateway itself. Enphase's cloud is only used to log in.
