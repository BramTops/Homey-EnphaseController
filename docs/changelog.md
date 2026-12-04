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
-->

All notable changes to the Enphase Controller app for Homey Pro, newest first.

## 2.2.0 (In development)

- Detects power outages (off-grid).
- Adds Flows for off-grid status.
- Reconnects after Envoy address changes.
- Fixes and improves device repair.

## 2.1.0 ([Testing](https://homey.app/en-nl/app/nl.creitive.enlighten/test/))

- Adds energy distribution widget.
- Shows Envoy Wi-Fi signal strength.

## 2.0.8 (2026-11-05)

- Fixes inflated solar energy today.
- Fixes missing inverter alert Flows.
- Prevents false alerts after gateway restarts.

## 2.0.7 (2026-11-03)

- Fixes readings marked outdated incorrectly.
- Keeps grid power updating more reliably.

## 2.0.6 (2026-11-03)

- Remembers validated Enphase credentials.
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
- Widget now supports external sources.
- Adds widget settings for min/max power.

## 2.0.1 (2026-10-19)

- Shows solar power per phase (optional).
- Shows grid power and voltage per phase (optional).
- Shows home power per phase (optional).
- Fixes daily energy resetting at wrong time.

## 2.0.0 (2026-10-12)

- This release reworks several internal systems for more reliability and future updates. Unfortunately some devices will have to be re-added.
- Adds Enphase battery monitoring.
- Adds animated energy flow widget (only for metered systems).
- Homey alarm support for inverter problems.
- Adds deprecation notices to timeline for older drivers.
- Adds French and German language support.
- Support for unwired production meters.

## 2026-10-06

- Restores legacy Envoy device driver.

## 2026-08-15

- Adds an "Always on" setting.
- Removes unused legacy Envoy device driver.

## 2026-06-27

- Fixes production limit errors.
- Improves meter detection.

## 2026-06-25

- Tests production limiting support.
- Falls back to standard control.
- Fixes rapid control changes.

## 2026-06-23

- Adds solar production limiting.
- Enables net export limits.

## 2026-06-18

- More consistent device naming and setting grouping.

## 2026-06-17

- Adds home electricity usage monitoring.
- Tracks grid imports and exports.
- Improves pairing wizard dark mode.

## 2026-06-12

- Improved authentication stability.

## 2026-06-09

- Improved login troubleshooting.

## 2026-06-07

- Monitors individual solar microinverters.
- Detects underperforming solar panels.
- Alerts when panels offline.
- Finds gateway IP automatically.
- Simpler and faster pairing.

## 2026-06-03

- Replaces default icons.

## 2026-06-01

- Prevents negative night-time solar readings.

## 2026-05-29

- Adds "Energy today" (kWh) status metric.
- More reliable pairing process.
- Improved compatibility with other Enphase apps.
- Improved gateway connection stability.
- Reduced memory and cpu usage.

## 2026-05-28

- Updates app store listing.
- Improved compatibility with other Enphase apps.
- Clearer pairing instructions.
- More readable status metrics.
- Adds metered gateway status.
- More reliable connection checks.
- Easier connection via manual IP.
- Supports IPv6 networks.
- Support for all account types.

## 2026-05-27

- Initial app release.
