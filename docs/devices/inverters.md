---
title: Enphase Solar inverters
parent: Devices
nav_order: 4
---

# 🩺 Enphase Solar inverters
{: .no_toc }

Every microinverter in one device, with alerts when a panel needs attention.
{: .fs-6 .fw-300 }

<details open markdown="block">
  <summary>On this page</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

---

## Overview

Enphase systems have a **microinverter behind every panel**. This device shows each one: its power, its status and how it compares to the others. **All inverters live in one device**, so systems with 10–40+ panels don't flood your device list.

{: .important }
Add an [Enphase Solar](solar.md) device first. This device uses its connection and account.

The inverters are numbered **Inverter 1, 2, 3, …** in order of serial number. The list is fixed when you add the device.

## Measurements

| Capability | Unit | Description |
|:--|:--|:--|
| **Inverter average** | W | Average power of all microinverters. |
| **Average load** | % | How hard the inverters work on average: their current power compared to the maximum each one has reported. |
| **Inverter *N* Power** | W | Power of one microinverter. One for each inverter. |
| **Inverter *N* Status** | text | **OK**, **Offline**, **Underperforming** or **Error**. See [alerts](#panel-health-alerts). |
| **Inverter *N* Alarm** | alarm | On when the status is not OK. Hidden on the device, but counted by Homey's *any alarm* cards. |

{: .note }
Microinverters report to the IQ Gateway (Envoy) **about every 5 minutes**, so these values update at that pace. That's how Enphase works, not a limit of the app.

## Panel health alerts

The app watches every inverter and raises an alert when something is wrong. An alert **clears itself** once the problem is gone.

| Alert | When | Status |
|:--|:--|:--|
| **Stale data** | An inverter has not reported for longer than the **Stale data timeout** (default 24 hours). | Offline |
| **Underperformance** | An inverter's **daily peak** is at least the **Inverter underperformance** threshold (default 15%) below the **median daily peak** of all inverters. | Underperforming |
| **Inverter mismatch** | The gateway reports a different set of inverters than when the device was added. | Error (all inverters) |

### How underperformance is checked

- The check runs **once a day, at sunset**: when production drops to 0 for the first time after it was producing. If that moment was missed (for example Homey was off), the check runs the next day.
- Each inverter's highest power of the day is compared to the **median** of all inverters. Comparing panels with each other filters out weather: a cloudy day lowers all of them equally.
- On very dark days (median peak of 25 W or less) the check is skipped, to avoid false alerts.

{: .tip }
Panels facing different directions, or in partial shade, will always peak lower than the rest. Raise the **Inverter underperformance** threshold if this gives you alerts you don't need.

### Inverter mismatch after changes

The list of inverters is stored when the device is added. If panels are added or replaced, the device reports a mismatch. **Remove and re-add the Solar inverters device** to load the new list.

## Inverter overview

Open the device and choose **Repair** to see a **table of all inverters**: power, last report, energy today, maximum power, status and any active alert. You can also change the alert thresholds there.

## Settings

| Setting | Default | Range |
|:--|:--|:--|
| [Inverter underperformance (%)](#inverter-underperformance) | 15 | 5–50 |
| [Stale data timeout (hours)](#stale-data-timeout) | 24 | 1–168 |

This device uses the connection and account of the [Enphase Solar](solar.md) device, so it has no account or gateway settings of its own. Both settings can also be changed in the [inverter overview](#inverter-overview).

### Inverter underperformance

**How it works:** at sunset, each inverter's highest power of the day is compared to the **median** of all inverters. An inverter that peaked at least this percentage lower is marked **Underperforming**. At 15%, with a median peak of 300 W, an inverter that peaked at 255 W or less is flagged.

**Why change it?**
- **Higher** (25–40%) when some panels face another direction or are partly shaded: they always peak lower and would otherwise alert every day.
- **Lower** (5–10%) on a uniform roof, to spot dirty panels or slowly failing inverters early.

### Stale data timeout

**How it works:** an inverter that hasn't reported for longer than this many hours is marked **Offline**.

**Why change it?**
- **Shorter** to hear about a dead inverter sooner. Keep it **longer than your longest night** (in winter up to 16–18 hours in northern Europe): inverters stop reporting after sunset, so a shorter timeout flags every panel each night.
- **Longer** (up to a week) if you get alerts during long dark periods or with snow on the panels.

{: .note }
The default of 24 hours covers a full night everywhere, so it only alerts when an inverter has missed a whole day of production.

## Flow cards

### When…

| Card | Tokens | Notes |
|:--|:--|:--|
| *An inverter alert was triggered* | Inverter Serial, Inverter Index, Alert Type, Alert Message | Fires when an alert is raised, and again when its details change (for example the number of hours an inverter has been silent). For a mismatch, Inverter Index is 0. |
| *Inverter [inverter] power output changed* | Inverter Serial, Inverter Index, Power (W) | Choose one inverter or **Any Inverter**. |

### Then…

| Card | Notes |
|:--|:--|
| *Clear all active alerts* | Resets every inverter to OK. If the problem continues, the alert comes back on the next check. |
| *Clear active alert for inverter [inverter]* | Clears the alerts of one inverter. |

{: .tip }
**Example:** *When* an inverter alert was triggered → *Then* send a push notification with **Alert Message** and **Inverter Index**. You'll hear about a broken panel within a day, instead of when your yearly yield is low.
