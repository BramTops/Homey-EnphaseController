---
title: Enphase Battery
parent: Devices
nav_order: 3
---

# 🔋 Enphase Battery
{: .no_toc }

Your IQ Batteries, live in Homey and Homey Energy.
{: .fs-6 .fw-300 }

<details open markdown="block">
  <summary>On this page</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

---

## Overview

**Enphase Battery** shows the power, charge level and energy of the **IQ Batteries** connected to your IQ Gateway (Envoy). All batteries on one gateway are combined into **one device**. In Homey Energy it is a **home battery**, so charged and discharged energy are counted correctly.

{: .important }
This device **monitors** the battery. It **cannot control** it: no charge or discharge commands and no changes to the battery mode.

{: .hardware }
Needs **IQ Batteries** (Enphase Ensemble storage). Without a battery the device still works, but shows the warning *No battery detected on this gateway*.

## Measurements

| Capability | Unit | Description |
|:--|:--|:--|
| **Battery power** | W | **Positive = charging**, **negative = discharging**. |
| **Battery level** | % | State of charge. With several batteries, this is the average weighted by capacity when the capacity of every unit is known. |
| **Charged** | kWh | Total energy put into the battery. |
| **Discharged** | kWh | Total energy taken from the battery. |
| **Last Envoy update** | time | When the newest battery reading was taken. |

### About the charged and discharged totals

- When the gateway has a **battery meter** (storage CT), its counters are used.
- Otherwise the app **calculates** them from battery power over time. These totals can differ slightly from the Enphase app.
- Totals are kept **per gateway**: removing and re-adding the device continues where it left off, so Homey Energy doesn't see a jump.

## Settings

| Setting | Default | Group |
|:--|:--|:--|
| [Email address / Password](#email-address-and-password) | from pairing | Enphase account |
| [Serial number / Local IP address](#serial-number-and-local-ip-address) | from pairing | IQ Gateway (Envoy) |
| [Update interval](#update-interval) | 15 s | Advanced |

The settings page also shows a note on how [charged and discharged energy](#about-the-charged-and-discharged-totals) are counted.

### Email address and password

The Enphase account the app uses to log in to the gateway. **Leave the password empty** to keep the saved one. Only enter it after you changed your password at Enphase, or to switch to another account. The new login is tested first; if it fails, the old one keeps working.

The Battery device is read-only, so an owner account is enough.

### Serial number and local IP address

Which gateway this device belongs to. Both are filled in during pairing. The app **finds the gateway again by itself** when it gets a new IP address. Enter an IP address, not a hostname.

### Update interval

**How it works:** how often battery power and charge level are read: 5 to 120 seconds, default 15. All devices of one gateway share a single connection, and the **fastest interval of those devices is used for all of them**.

**Why change it?** Shorter for Flows that respond to the battery charging or discharging; longer when your gateway is slow or unresponsive (see [Why not shorter by default?](../faq.md#why-isnt-the-default-update-interval-shorter)). Charge level changes slowly, so the default is fine for most uses.

## Flow cards

The Battery device uses Homey's standard cards, for example:

- **When:** *Battery power changed*, *Battery level changed*.
- **And:** *Battery level is above …*.

{: .tip }
Use *Battery level* together with [Production control](../guides/production-control.md) or the [Grid](grid.md) values to run heavy appliances when the battery is full and the sun is still shining.

## Good to know

- During a power outage, the batteries keep reporting that they are connected to the grid. Outages are detected through an IQ System Controller or IQ Meter Collar instead: see [Off-grid detection](../guides/off-grid.md).
- The battery also shows up in the [dashboard widgets](../widgets.md) as charging or discharging, with its charge level.
