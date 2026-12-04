---
title: Legacy devices
parent: Devices
nav_order: 5
---

# 🗄️ Legacy devices
{: .no_toc }

Older device types that are being retired, and how to replace them.
{: .fs-6 .fw-300 }

---

{: .warning }
These devices are **deprecated** and **will be removed in a future version** of the app. They still work, but get no new features or fixes (and **Repair** only shows a reminder to replace them). When they are removed, Flows that use them stop working.

{: .note }
While the legacy devices are being retired, the current devices can still get small changes that need you to fix a Flow, such as a renamed energy value. The app keeps these rare and moves your devices over by itself, but a Flow card that uses the changed value may need to be selected again. Insights history of a changed value starts again from that moment.

## Which devices?

| Legacy device | Replaced by |
|:--|:--|
| **Envoy Gateway (Legacy)** | [Enphase Solar](solar.md) |
| **Enphase Solar (Legacy)** | [Enphase Solar](solar.md) |
| **Enphase Home (Legacy)** | [Enphase Grid](grid.md) |

The current devices are faster (live updates instead of every 2 minutes), have per-phase values, off-grid detection, battery support and work with the [dashboard widgets](../widgets.md).

Your Homey timeline shows a reminder when you still have a legacy device.

## How to switch

1. **Note your Flows.** Write down or screenshot the Flows that use the legacy device.
2. **Remove the legacy device** in Homey.
3. **Add the new device** (*Enphase Solar* or *Enphase Grid*). Your saved account is offered, so you don't need to type it again.
4. **Rebuild your Flows** with the new device.

{: .important }
> **Why remove first?** An *Enphase Solar* device stays **unavailable** while an *Envoy Gateway (Legacy)* or *Enphase Solar (Legacy)* device exists for the same gateway. This stops two devices from controlling production at the same time. Once the legacy device is gone, the new one becomes active by itself, usually within a few minutes. You can speed this up by restarting the app, changing any of its settings or running **Repair**.
>
> *Enphase Home (Legacy)* and *Enphase Grid* can exist side by side, but then Homey Energy counts your grid energy **twice**.

{: .note }
Insights history of the legacy device is not moved to the new device.
