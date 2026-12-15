---
title: Off-grid detection
parent: Good to know
nav_order: 3
---

# ⚡ Off-grid detection
{: .no_toc }

Know when the power goes out, and when it comes back.
{: .fs-6 .fw-300 }

<details open markdown="block">
  <summary>On this page</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

---

{: .hardware }
Requires an **IQ System Controller** or an **IQ Meter Collar**. Batteries alone can't detect outages, because they keep reporting "grid-tied" during an outage.

## Where to find it

Off-grid detection is part of the [Enphase Grid](../devices/grid.md) device. The **Grid status** and **Off-grid** capabilities and their Flow cards are **added automatically** once the app sees a System Controller or Meter Collar. You don't need to re-add the device. They are never removed automatically.

## How fast is an outage detected?

| Update interval | Outage seen within |
|:--|:--|
| 5 s | about 20 seconds |
| **15 s (default)** | **about 30 seconds** |
| 120 s | about 120 seconds |

The app checks the grid status at most every 20 seconds, rounded up to the next update. The [update interval](../getting-started.md#settings-shared-by-all-devices) is set in the device settings.

When no fresh status arrives for about **90 seconds** (3 missed checks at the default interval), the status becomes **Unknown**.

## Status values

| Grid status | Meaning |
|:--|:--|
| 🟢 **On-grid** | Normal operation. |
| 🔴 **Off-grid** | The house runs on backup power. |
| 🟠 **Synchronizing with grid** | Grid power is back. The system is matching it before reconnecting; the house is still on backup power. |
| ⚪ **Unknown** | No reliable information: the IQ Gateway (Envoy) can't be reached, the readings are too old, or the controller sends values the app doesn't recognise. |

{: .note }
After an app restart, the last known status stays until a fresh reading arrives. It doesn't switch to Unknown.

## Flow cards

| Card | Type | Fires / is true when |
|:--|:--|:--|
| *The house went off-grid* | When | **Once** when the gateway first reports Off-grid or Synchronizing, whichever comes first. Losing contact with the gateway does not trigger this card. |
| *The house is back on the grid* | When | **Once** when the status becomes On-grid again. Synchronizing doesn't count, so it fires after reconnection is finished. |
| *The grid status changed* | When | On **every** change, including to and from Unknown and Synchronizing. Tokens: **Grid status** (text) and **Off-grid** (yes/no). |
| *The house is / is not off-grid* | And | Off-grid and Synchronizing count as off-grid. Unknown does not. |

{: .tip }
> **Use *went off-grid* and *back on the grid* to react to real outages.** They fire **once per outage**, even when the app restarts in the middle of one, and *Unknown* values in between don't make them fire again.
>
> *The grid status changed* also fires when the gateway is briefly unreachable, so it's better for logging than for actions.

The first value after the capability is added doesn't fire *The grid status changed*: it's a starting point, not a change.

## Going off-grid on purpose

{: .hardware }
Requires an **IQ System Controller**. Not available with an IQ Meter Collar.

With a System Controller, the Grid device can be **turned on and off**, like other Homey devices. *Off* asks the System Controller to disconnect the house from the grid, so it runs on the battery. *On* connects it again. Use Homey's standard *Turn on* and *Turn off* cards, or the switch on the device.

{: .note }
**[Always on](../devices/grid.md#always-on) is enabled by default**, so the house can't be switched off-grid by accident, for example by a *Turn all devices off* Flow. Turn it off in the device settings first.

- **On/off** shows what the IQ Gateway (Envoy) reports was requested. The **Grid status** shows where the house really is. During a power outage the device can stay *on* while the status is *Off-grid*.
- The **Grid status** doesn't change when you switch. It changes only when the gateway reports that the house really is off-grid or back on the grid. The app checks right after you switch, so this usually takes a few seconds.
- Going back on the grid first passes through **Synchronizing with grid**. That can take a while.
- The *went off-grid* and *back on the grid* cards also fire when you switch on purpose.
- If the gateway refuses the command, you get an error.

{: .warning }
> While off-grid, the whole house runs on the battery and nothing recharges it from the grid. Keep an eye on the battery level, and check with your installer before using this regularly.

## Flow ideas

- **Save the battery:** *When* the house went off-grid → *Then* turn off the heat pump, the car charger and the dryer.
- **Get notified:** *When* the house went off-grid → *Then* send a push notification. Add a second Flow for *back on the grid*.
- **Restore after an outage:** *When* the house is back on the grid → *Then* turn appliances back on, or resume the car charger.
- **Guard other Flows:** add *And the house is not off-grid* to Flows that start heavy appliances.

{: .note }
Homey and your network equipment need power to run these Flows during an outage. Make sure they are on backed-up circuits.
