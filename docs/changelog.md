---
title: Changelog
nav_order: 9
---

# Changelog

<!--
Store rules, for this file and .homeychangelog.json (JSON cannot hold comments, so they are kept here):
- Non-technical and outcome-focused: no jargon, variables or config details.
- 3-7 words per line.
- .homeychangelog.json: no "- " prefixes, items separated by " \n", both `en` and `nl`.
- Release status in headings: use "(In development)" for unreleased work, "([Testing](https://homey.app/en-nl/app/nl.creitive.enlighten/test/))" for test builds, and "(YYYY-MM-DD)" once released.

Homey store vs. this page:
- The Homey store freezes each version's text from .homeychangelog.json when that build is published; later edits to older entries never reach the store. It lists every build, test-only ones included, dated by build date.
- So leave published entries in .homeychangelog.json as they are; it mirrors the store.
- This page lists public releases only: merge test-only versions into the public release that followed, dated by the day it went live. Which builds went live is only visible in the Homey Developer Tools build list.
-->

All notable changes to the Enphase Controller app for Homey Pro, newest first.

## 2.2.3 (In development)

- More reliable with slow gateways.
- Checks [the gateway's serial number before connecting](getting-started.md#gateway-check).

## 2.2.2 (2026-12-22)

- Fixes missed [off-grid alerts during synchronization](guides/off-grid.md#flow-cards).
- Avoids [unnecessary switches between Ethernet and Wi-Fi](guides/data-freshness.md#when-the-gateway-doesnt-answer).

## 2.2.1 (2026-12-22)

- Detects [power outages (off-grid)](guides/off-grid.md).
- Adds [Flows for off-grid status](guides/off-grid.md#flow-cards).
- Adds [switching the house off-grid](guides/off-grid.md#going-off-grid-on-purpose).
- New devices default to [Always on](devices/solar.md#always-on).
- [Reconnects after IQ Gateway (Envoy) IP changes](guides/data-freshness.md#when-the-gateway-doesnt-answer).
- Fixes and improves device repair.

## 2.1.0 (2026-12-10)

- Adds [energy distribution widget](widgets.md#energy-distribution).
- Shows [IQ Gateway (Envoy) Wi-Fi signal](devices/solar.md#measurements).

## 2.0.8 (2026-11-05)

- Fixes inflated solar energy today.
- Fixes missing inverter alert Flows.
- Prevents false alerts after gateway restarts.

## 2.0.7 (2026-11-03)

- Fixes readings marked outdated incorrectly.
- Keeps grid power updating more reliably.

## 2.0.6 (2026-11-03)

- [Remembers validated Enphase credentials](getting-started.md#adding-more-devices).
- Clarifies rejected login details.
- Improves handling of outdated power readings.

## 2.0.5 (2026-10-28)

- Fixes solar power not updating.

## 2.0.4 (2026-10-27)

- Updated app store metadata.

## 2.0.3 (2026-10-22)

- Widget improvements.

## 2.0.2 (2026-10-22)

- Widget visual update.
- Widget now supports [external sources](widgets.md#using-other-brands).
- Adds [widget settings](widgets.md#settings) for min/max power.

## 2.0.1 (2026-10-19)

- Shows [solar power per phase](devices/solar.md#per-phase-values) (optional).
- Shows [grid power and voltage per phase](devices/grid.md#per-phase-values) (optional).
- Shows [home power per phase](devices/grid.md#per-phase-values) (optional).
- Fixes daily energy resetting at wrong time.

## 2.0.0 (2026-10-12)

- This release reworks several internal systems for more reliability and future updates. Unfortunately some devices will have to be re-added.
- Adds [Enphase battery monitoring](devices/battery.md).
- Adds animated [energy flow widget](widgets.md#energy-flow) (only for metered systems).
- Homey alarm support for [inverter problems](devices/inverters.md#panel-health-alerts).
- Adds deprecation notices to timeline for [older drivers](devices/legacy.md).
- Adds French and German language support.
- Support for [unwired production meters](devices/solar.md#ignore-production-meter).

## 1.5.4 (2026-10-06)

- Restores the Envoy Gateway (Legacy) device.

## 1.5.3 (2026-08-15)

- Adds an ["Always on" setting](devices/solar.md#always-on).
- Removes the unused Envoy Gateway (Legacy).

## 1.5.2 (2026-06-27)

- Fixes production limit errors.
- Improves meter detection.

## 1.5.1 (2026-06-25)

- Tests production limiting support.
- Falls back to standard control.
- Fixes rapid control changes.

## 1.5.0 (2026-06-23)

- Adds [solar production limiting](guides/production-control.md).
- Enables [net export limits](guides/production-control.md#production-limit-modes).

## 1.4.0 (2026-06-18)

- More consistent device naming and setting grouping.

## 1.3.6 (2026-06-17)

- Adds [home electricity usage monitoring](devices/grid.md#home-consumption).
- Tracks [grid imports and exports](devices/grid.md).
- Improves pairing wizard dark mode.

## 1.3.5 (2026-06-15)

- Added support for [metered gateway readings](devices/solar.md#where-does-solar-power-come-from).

## 1.3.4 (2026-06-12)

- Improved authentication stability.

## 1.3.3 (2026-06-09)

- Improved login troubleshooting.

## 1.3.2 (2026-06-09)

- Configure [underperforming inverter threshold](devices/inverters.md#inverter-underperformance).
- Instant feedback clearing alerts.

## 1.3.1 (2026-06-07)

- Fix bug in authentication flow.

## 1.3.0 (2026-06-07)

- Monitors [individual solar microinverters](devices/inverters.md).
- Detects [underperforming solar panels](devices/inverters.md#panel-health-alerts).
- Alerts when [panels offline](devices/inverters.md#panel-health-alerts).
- Finds [gateway IP automatically](getting-started.md#adding-your-first-device).
- Simpler and faster pairing.

## 1.2.1 (2026-06-03)

- Prevents negative night-time solar readings.
- Replaces default icons.

## 1.2.0 (2026-05-30)

- Adds ["Energy today" (kWh)](devices/solar.md#measurements) status metric.
- More reliable pairing process.
- Improved compatibility with other Enphase apps.
- Improved gateway connection stability.
- Reduced memory and cpu usage.

## 1.1.0 (2026-05-28)

- Updates app store listing.
- Improved compatibility with other Enphase apps.
- Clearer pairing instructions.
- More readable status metrics.
- Adds [metered gateway status](devices/solar.md#status-values).
- More reliable connection checks.
- Easier connection via manual IP.
- Supports IPv6 networks.
- Support for [all account types](getting-started.md#which-enphase-account).

## 1.0.0 (2026-05-26)

- Initial app release.
