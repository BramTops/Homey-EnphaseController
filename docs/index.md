---
title: Home
layout: home
nav_order: 1
description: "Enphase Controller for Homey Pro: solar, battery and grid from your Enphase IQ Gateway (Envoy), live in Homey."
permalink: /
---

# Enphase Controller for Homey
{: .fs-9 }

See the watts. Set the rules.
{: .fs-6 .fw-300 }

[Get it in the Homey App Store](https://homey.app/en-nl/app/nl.creitive.enlighten/){: .btn .btn-primary .fs-5 .mb-4 .mb-md-0 .mr-2 }
[Try the test version](https://homey.app/en-nl/app/nl.creitive.enlighten/test/){: .btn .fs-5 .mb-4 .mb-md-0 }

💬 Questions or feedback? Join the [Homey Community topic](https://community.homey.app/t/app-pro-enphase-controller/155720) ([Dutch community topic](https://community.homey.app/t/app-pro-enphase-controller-nl/163515)).<br>
🐞 Found a bug? [Report a problem](report-a-problem.md).
{: .fs-4 .mt-4 }

---

Enphase Controller connects your **Homey Pro** to the **Enphase IQ Gateway (Envoy)** over your local network. Your solar panels, IQ Batteries and grid connection show up in Homey, so you can see them live, log them in Insights, follow them in Homey Energy and use them in Flows.

The app can do more than watch: with the right account and hardware you can **switch solar production on and off** or **limit what you export** when it matters, for example when energy prices go negative. It also keeps an eye on every microinverter and **alerts you when a panel goes quiet or underperforms**, long before it shows up on your bill.

## What's new

The latest version is **2.1.0**: a new energy distribution widget and the IQ Gateway (Envoy) Wi-Fi signal. Version **2.2.1** is [in testing](https://homey.app/en-nl/app/nl.creitive.enlighten/test/): off-grid detection with new Flows, switching the house off-grid on purpose, and automatic reconnection when the gateway gets a new IP address. See the full [changelog](changelog.md).

## Highlights

- **Live solar power**: every 15 seconds by default, straight from the gateway on your network. Energy today and lifetime totals.
- **Grid and home**: import, export and home consumption, with per-phase values on 3-phase systems.
- **IQ Battery**: battery power, charge level and charged/discharged energy, ready for Homey Energy.
- **Production control**: turn production on/off, or limit it (custom limit, zero export or no production at all).
- **Panel health**: per-microinverter power and status, with alerts for offline or underperforming panels.
- **Power outages**: know when the house goes off-grid and when it is back on the grid.
- **Dashboard widgets**: animated energy flow and energy distribution widgets, which can also show data from other brands.
- **Local**: everything runs between Homey and the gateway. Enphase's cloud is only used to log in.

{: .hardware }
Which capabilities you get depends on your gateway, CT clamps, batteries, account type and wiring. The app detects this automatically and only shows what your system supports. See [Hardware and features](guides/hardware.md) for the full overview.

## Devices

The app has four current device types. Each one is added separately, so you only add what you need.

| Device | What it does | Needs |
|:--|:--|:--|
| [**Enphase Solar**](devices/solar.md) | Solar power and energy, production on/off, production limiting, gateway status. | Any IQ Gateway (Envoy) |
| [**Enphase Grid**](devices/grid.md) | Grid import/export, home consumption, voltage per phase, off-grid status. | Consumption CT clamps |
| [**Enphase Battery**](devices/battery.md) | Battery power, charge level, charged/discharged energy. | IQ Battery |
| [**Enphase Solar inverters**](devices/inverters.md) | Power and status per microinverter, panel health alerts. | An Enphase Solar device on the same gateway |

Next to the devices, the app adds two dashboard widgets: [Energy flow and Energy distribution](widgets.md).

### Legacy devices are being retired

{: .warning }
> **Envoy Gateway (Legacy)**, **Enphase Solar (Legacy)** and **Enphase Home (Legacy)** are deprecated and **will be removed in a future version**. They still work for now, but they get no new features. Replace them with the current devices as soon as you can.
>
> See [Legacy devices](devices/legacy.md) for how to switch without losing your setup.
>
> During this transition the current devices can still get small changes that need a Flow to be fixed. See [Legacy devices](devices/legacy.md).

## Get started

1. Install [Enphase Controller](https://homey.app/en-nl/app/nl.creitive.enlighten/) on your Homey Pro.
2. Add an **Enphase Solar** device. The app finds your gateway on the network.
3. Add the other devices you want: Grid, Battery and Solar inverters. Your login is remembered, so this takes a few clicks.

The full walkthrough, including which Enphase account to use, is in [Getting started](getting-started.md).

## Good to know

- [Getting started](getting-started.md): pairing, account types, update interval and connection.
- [Hardware and features](guides/hardware.md): which hardware unlocks which capability.
- [Production control](guides/production-control.md): on/off, production limits and zero export.
- [Off-grid detection](guides/off-grid.md): how power outages are detected and which Flows fire.
- [Panel health alerts](devices/inverters.md#panel-health-alerts): offline and underperforming panels.
- [Dashboard widgets](widgets.md): energy flow and distribution, including other brands.
- [Updates and data freshness](guides/data-freshness.md): how fast values update and what happens when the gateway is unreachable.
- [FAQ and troubleshooting](faq.md): common questions and solutions.

**For developers:** the [Gateway API reference](protocols.md) documents the local Enphase gateway endpoints this app uses, with what is known and what is still uncertain.

## Support

- Questions and feedback: the [Homey Community topic](https://community.homey.app/t/app-pro-enphase-controller/155720) ([Dutch community topic](https://community.homey.app/t/app-pro-enphase-controller-nl/163515)).
- Bugs: see [Report a problem](report-a-problem.md).
- If you like the app, you can [sponsor its development](https://github.com/sponsors/BramTops).
