---
title: Production control
parent: Good to know
nav_order: 2
---

# Production control
{: .no_toc }

Turn solar production off, cap it, or stop exporting, from Homey.
{: .fs-6 .fw-300 }

<details open markdown="block">
  <summary>On this page</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

---

## What you need

{: .hardware }
> | To… | You need |
> |:--|:--|
> | Turn production **on/off** | An **installer/DIY** account |
> | **Limit** production or export | An installer/DIY account, a **metered gateway** (production CT clamps) and a gateway that **supports production limits** |
>
> The [Enphase Solar](../devices/solar.md#status-values) device shows what you have: **Control access**, **Metered gateway** and **Production limiting**. Controls you can't use are not shown.

Whether the gateway supports limits is **tested** when you pair the device, log in again, or when the gateway becomes metered. The test briefly writes a limit and immediately puts your original setting back.

## Production on/off

The **Power production** switch works on every gateway, but in two different ways:

| Gateway | Off means | Speed |
|:--|:--|:--|
| **With production limiting** | Production limit set to 0 W (*No production* mode) | Fast |
| **Without production limiting** | Production turned off at the gateway | Slower |

On gateways with production limiting the app uses the 0 W limit on purpose: it stops the microinverters without the side effects of the gateway's full "off" command.

Turning the switch **on** always returns to *Normal solar production*.

## Production limit modes

{: .hardware }
Only on gateways with **production limiting**.

| Mode | What happens | Uses |
|:--|:--|:--|
| **Normal solar production** | No limit. The panels produce everything they can. | – |
| **Custom solar production** | Total production is capped at the **Production limit**. | Production limit (W) |
| **Self-use only** | Export to the grid is capped. Panels produce what the house (and battery) can use, plus the offset. | **Self-use offset** setting (W, default 0) |
| **No production** | Production limited to 0 W. Same as switching off. | – |

Good to know:

- The **Production limit** value only applies in *Custom solar production* mode. Changing it in another mode remembers it for the next time you choose *Custom*.
- Choosing *Normal*, *Custom* or *Self-use only* turns the **Power production** switch on; *No production* turns it off.
- **Self-use only** needs consumption CT clamps to work well, because the gateway has to know what the house uses.
- The device always shows the mode **the gateway is actually using**, also when it was changed elsewhere, for example in the Enphase app.

## Always on

Turn on **Always on** in the Solar device settings to make sure nothing switches production off by accident. It blocks *Off* and *No production*, also from *Turn all devices off* Flows. Turning it on while production is off switches production back on.

## The gateway's hourly cloud sync

{: .important }
The gateway syncs with Enphase's cloud **every hour**, and this can reset a local "off" command. The app checks the gateway's state regularly and **switches production off again** when it was reset. Because of this, production can resume for a short moment (up to about two minutes) after the hour changes.

## Example: negative energy prices

With a dynamic energy contract, exporting can cost money when prices go negative. Combined with a dynamic tariff app in Homey:

- **When** the energy price changes
- **And** the price is below 0
- **Then** set **Production limit mode** to *Self-use only* (keep using your own solar, export nothing)

And a second Flow that sets *Normal solar production* again when the price is 0 or higher.

{: .tip }
Without production limiting, use *Turn off* in the first Flow and *Turn on* in the second. The house then uses the grid while production is off, which is usually cheap when prices are negative.

## Error messages

| Message | Cause |
|:--|:--|
| *You need an Installer/Maintainer account…* | The account is an owner account. Log in with an installer/DIY account in the device settings or with **Repair**. |
| *This gateway does not appear to be metered…* | Limits need production CT clamps. |
| *This device is set to 'Always on'…* | Turn off **Always on** first. |
| *Not active: an Envoy Gateway (Legacy) or Enphase Solar (Legacy) device exists…* | Remove the legacy device first. See [Legacy devices](../devices/legacy.md). |
