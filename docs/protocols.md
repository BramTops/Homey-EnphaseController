---
title: Gateway API reference
nav_order: 8
---

# 🛠️ Enphase gateway API reference
{: .no_toc }

Local (LAN) and cloud API notes for the Enphase IQ Gateway (Envoy), Ensemble storage (IQ Battery, IQ System Controller) and microinverters.
{: .fs-6 .fw-300 }

{: .note }
> **For developers and the curious.** These are the working notes behind Enphase Controller: the endpoints the app uses, what their fields mean, and what is known (or still unknown) about them. You don't need any of this to use the app. Feel free to use it for your own projects; corrections and new observations are welcome as a [GitHub issue](https://github.com/BramTops/Homey-EnphaseController/issues) or pull request.
>
> Enphase does not publicly document most of these endpoints. They can change with any firmware update.

<details markdown="block">
  <summary>Contents</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

## Evidence labels

Every statement carries one of these labels, so you know how much to trust it.

| Label | Meaning |
|:--|:--|
| **Established**{: .label .label-green } | Implemented in the app's `lib/` folder and used in production, or stated in Enphase's technical brief ("Accessing IQ Gateway Local APIs or Local UI with Token-Based Authentication", January 2023, gateway software 7.0.x and later; cited as "Enphase brief"). |
| **Observed**{: .label .label-yellow } | Seen in a third-party source on one system; not independently confirmed. Main source: `nklerk/nl.nielsdeklerk.enphase` @ `728201bf` (MIT, 2026-08-29), one D8 firmware system, 3-phase, production CT plus net-consumption CT, two IQ Batteries ("nklerk"). |
| **Unverified**{: .label .label-red } | Carried over from earlier notes or secondary reading; no evidence in this repository or a pinned source. Do not build on it without a fixture (a real captured response). |

Firmware naming used below (D5.x, D7.x, D8.x) comes from earlier notes. Sources such as pyenphase and Home Assistant ("HA core") are cited with the version or commit that was checked.

---

## 1. Connection

* **Established:** HTTPS on port 443, self-signed certificate (certificate validation is disabled). Connect to a raw IP (IPv6 in square brackets); never `envoy.local` or other hostnames. mDNS names proved unreliable (not resolvable on Homey Pro, blocked on VLAN/mesh networks).
* **Established:** one shared keep-alive agent with a 4 s idle socket timeout. The gateway has few concurrent connection slots; idle sockets starve other clients and cause timeouts. The exact slot count (earlier notes say 4 to 8) is (unverified).
* **Established:** request timeouts 30 s for `/production.json`, 15 s for other endpoints (10 s for the cached `/ivp/meters` config read).
* **Observed (earlier maintainer measurements):** `/production.json` takes 1.6 to 9.3 s to compile on the gateway. It is the expensive call; `/ivp/meters/readings` and `/ivp/ensemble/power` are lighter (nklerk polls both every 2 s).
* **Data freshness is unresolved.** The Enphase brief says meter readings, per-inverter data and the consumption report update every 5 minutes. nklerk polls readings every 2 s and treats them as live. Prefer per-source timestamps (`readingTime`, `timestamp`, `lastReportDate`) over arrival time, and do not assume a 5-minute cadence for every endpoint.
* **Observed (nklerk):** `GET /info.xml` is unauthenticated and contains the gateway serial as `<sn>...</sn>`. Not used by this app yet.

---

## 2. Authentication

Gateway software 7.0.x and later requires a JWT for local endpoints (Enphase brief). Legacy gateways with an LCD do not.

### 2.1 Cloud JWT (established)

**Path A: Enlighten JSON API** (also the Enphase brief's programmatic flow)
1. `POST https://enlighten.enphaseenergy.com/login/login.json`, form fields `user[email]`, `user[password]` -> JSON with `session_id`.
2. `POST https://entrez.enphaseenergy.com/tokens`, JSON `{ "session_id", "serial_num", "username" }` -> plain-text JWT.

**Path B: Entrez portal scraping** (this app only; used when path A returns no installer/maintainer role; fragile because it parses HTML)
1. `GET https://entrez.enphaseenergy.com/login_main_page` -> cookies and CSRF token (`name="_csrf"`).
2. `POST https://entrez.enphaseenergy.com/login` (no redirect following), form `username`, `password`, `_csrf`, `authFlow=entrezSession`. Take updated cookies and CSRF token from the response.
3. `GET https://entrez.enphaseenergy.com/entrez_tokens` -> map the serial to its `Site` name in the dropdown; fall back to the serial itself (the GET can fail with 500 on plain owner accounts).
4. `POST https://entrez.enphaseenergy.com/entrez_tokens`, form `serialNum`, `Site`, `_csrf` -> JWT inside the `<textarea id="*JWT*">`.

The app tries A first and keeps that token when it carries a maintainer/installer role; otherwise it also tries B and prefers B only if B yields the higher role. Role comes from the JWT payload (`enphaseUser` or `roles` equal to `installer`/`maintainer`).

Other Enphase-documented ways to get a token: the web UI at `https://entrez.enphaseenergy.com`, or, when logged in to Enlighten, a browser GET of `https://enlighten.enphaseenergy.com/entrez-auth-token?serial_num=<serial>`, which returns the token and its expiry as an epoch timestamp (Enphase brief). Neither is used by the app.

**Token lifetime (Enphase brief):** System Owner tokens are valid for 1 year; Installer tokens for 12 hours. An installer who is also a system owner (self-installer) gets a 12-hour token from the web UI; the programmatic flow above is the alternative. The app relies only on the JWT `exp` claim.

### 2.2 Local session (established)
1. `GET https://<ip>/auth/check_jwt` with `Authorization: Bearer <JWT>` -> HTTP 200 and a `set-cookie` session cookie.
2. Send the Bearer header and the cached cookie on every local request. Cache the cookie: the gateway keeps few sessions, so re-running `check_jwt` per request evicts others.
3. On HTTP 401: drop the cached cookie, repeat step 1, retry the request once.
4. Never discard the JWT because of a local failure (401, 503, timeout). Only a cloud login rejection invalidates the credentials.

nklerk sends only the Bearer header (no cookie) and reads work (observed). Whether writes work without the cookie is (unverified).

---

## 3. Solar and meter telemetry (local)

### 3.1 `GET /ivp/meters` - CT configuration (established)
```json
[
  { "eid": 704643328, "state": "enabled", "measurementType": "production",
    "phaseMode": "split", "phaseCount": 2, "meteringStatus": "normal", "statusFlags": [] },
  { "eid": 704643584, "state": "enabled", "measurementType": "net-consumption",
    "phaseMode": "split", "phaseCount": 2, "meteringStatus": "normal", "statusFlags": [] }
]
```
* `state` `"enabled"` means the CT is active; `"disabled"` means installed but inactive.
* `measurementType`: `production`, `net-consumption`, `total-consumption`, or generic `consumption` (older firmware, D5.x and earlier per earlier notes). A generic `consumption` CT is ambiguous between grid and home; it needs configuration evidence.
* **Combiner/PCS CT types (observed):** firmware 8.3.x also lists `storage`, `backfeed`, `load`, `evse` and `pv3p`, usually `disabled`. Source: pyenphase @ `fc236a9` (2026-11-17), fixtures `8.3.1598_collar`, `8.3.5422_standard-no-eim`, `8.3.5433_tot_is_net_cons` and `8.3.6087_storage_ct_drops`, all split-phase US systems. The eids were the same in every fixture: production `704643328`, net/total-consumption `704643584`, storage `704643840`, backfeed `704644352`, load `704644608`, evse `704644864`, pv3p `704645120` (base `0x2A000100` plus `0x100` per slot; `0x400` unused). Do not hard-code these eids; match by `measurementType`. The app ignores the types it does not know (`classifyMeters` in `lib/energyModel.js`). For `evse`, see section 6.1.
* Production and consumption CTs can be enabled together. A storage CT may also be listed (storage meter with lifetime counters) (unverified; mentioned in the Enphase brief only as "storage" readings, hardware dependent).
* The config can change when an installer enables/disables a CT, so it should be refreshed rather than cached forever.

### 3.2 `GET /ivp/meters/readings` - CT measurements (established)
Array of meters matched by `eid`; each has `activePower` (W, signed), `actEnergyDlvd` / `actEnergyRcvd` (cumulative Wh), `voltage`, `current`, `freq`, `timestamp`, plus a `channels` array with the same fields per phase/line (Enphase brief sample).
* `actEnergyDlvd` = delivered (import for the net-consumption meter); `actEnergyRcvd` = received (export for the net-consumption meter).
* Net-consumption `activePower`: **+ import, - export**. Used by this app. nklerk also uses + = import but its own source comment says it was never verified against a clear import/export event, so treat the sign as plausible, not proven.
* Production meter `activePower` can be slightly negative at night; clamp to 0.
* **Disabled CTs still report readings (observed, pyenphase fixtures above):** every CT slot from `/ivp/meters` has a readings entry, enabled or not, and a disabled one can show noise. In `8.3.1598_collar` the disabled `evse` CT reported `activePower` -14.6 W, `actEnergyDlvd` 123 Wh and a negative `actEnergyRcvd` (-19.7 Wh). Only read an eid whose `/ivp/meters` entry is `state: "enabled"`. The readings can also include an eid that `/ivp/meters` does not list (`1023410688`, all zeros); pyenphase ignores it.

**Per phase (`channels[]`).** On a 3-phase gateway each meter's `channels` has one entry per phase with its own `activePower` and `voltage` (plus `current`, `pwrFactor` and energy counters). Observed ([pull request #4](https://github.com/BramTops/Homey-EnphaseController/pull/4) of this repository, one IQ Gateway Metered, 3-phase, firmware D8.3.5289, 2026-08-16): per-phase `activePower` of the production and net-consumption meters matched `/ivp/livedata/status` within about 10 W (5035 W PV: 1888 / 242 / 2904 W against 1888 / 237 / 2910 W), and the channels sum to the meter total. nklerk's system (section Evidence labels) is also 3-phase but this was not checked against its data.
* The app maps channel index 0, 1, 2 to L1, L2, L3. That order is **assumed**, not documented; the gateway does not label the phases. A meter with fewer than two channels (or none) counts as single-phase. A split-phase (two-leg) system would show two channels; (unverified: no sample).
* Same signs as the totals: net-consumption + import, - export. Solar per phase is clamped to 0 like the total.
* Voltage is read from the net-consumption meter only. Whether the production meter's channel voltages equal it is (unverified).
* **Home per phase.** A total-consumption meter has its own channels and is used as is (clamped to 0). Without one, the app derives `max(0, solar + grid)` per phase, as the gateway does for its own aggregate (observed in PR #4: 444 W derived against 428 W reported by livedata, within a polling interval), and **only when the system is known to have no battery**. No local source for per-phase battery power is established: `/ivp/ensemble/power` reports one value per battery unit without phases (section 5.1), a storage meter's `channels` are (unverified), and the per-phase `storage` block of `/ivp/livedata/status` has never been seen on a system with a battery. Subtracting the battery from a single phase, or evenly, would be a guess, so there is no per-phase home value with a battery and no total-consumption meter.

### 3.3 `GET /production.json` - aggregate (established)
```json
{
  "production":  [ { "type": "inverters", "activeCount": 12, "wNow": 3450, "whLifetime": 4567890, "readingTime": 1718467200 },
                   { "type": "eim", "wNow": 3452, "whLifetime": 4568100, "readingTime": 1718467200 } ],
  "consumption": [ { "type": "total-consumption", "wNow": 850, "whLifetime": 9876540, "readingTime": 1718467200 },
                   { "type": "net-consumption", "wNow": -2600, "whLifetime": 5308440, "readingTime": 1718467200 } ],
  "storage":     [ { "type": "acb", "wNow": 0, "whLifetime": 0, "percentFull": 0 } ]
}
```
Units: `wNow` W, `whLifetime` Wh.
* **Metered** (production CT): `production` has an `eim` entry; prefer it when enabled and `whLifetime > 0`. **Unmetered**: only the `inverters` entry (sum of reporting microinverters); `consumption` is absent, zero or a placeholder.
* **Metered gateway without production CT clamps** (observed once, IQ Gateway metered, fw D8.3.5169): `/ivp/meters` still lists the production meter as `state: "enabled"` (`meteringStatus: "normal"`, `statusFlags: []`) and `production` has an `eim` entry with `whLifetime > 0`, but its `wNow` only shows a few watts of noise (0.5-3 W, also at night) while the `inverters` entry reports the real production. Nothing in the configuration tells the two situations apart, so the app compares both readings once at pairing (meter < 10 W and < 10% of an inverter total of at least 100 W) and presets the solar device setting `ignore_production_meter`. The user can change it afterwards; it is never re-evaluated at runtime.
* **Consumption CT modes:** *total-consumption* (CT on the load side; always >= 0, net grid = load - solar) and *net-consumption* (CT on the mains; + import, - export, load = net + solar).
* **Firmware variations (handled by checking both `measurementType` and `type`):** older firmware names the consumption entries by `type` (`total-consumption`, `net-consumption`); D7.x/D8.x entries may all use `type: "eim"` and be told apart by `measurementType`.
* `storage` here is the legacy AC Battery shape. For IQ Battery use `/ivp/ensemble/*` (section 5).

### 3.4 `GET /api/v1/production/inverters` - microinverters (established)
```json
[ { "serialNumber": "121935144671", "lastReportDate": 1654171836, "devType": 1, "lastReportWatts": 15, "maxReportWatts": 38 } ]
```
Per-inverter last report and maximum reported watts; `lastReportDate` is epoch seconds. Updates every 5 minutes (Enphase brief).

### 3.4a `GET /home.json` - gateway home status (observed)
Observed (IQ Gateway Metered, firmware D8.3.5289, 2026-11-12): requires the JWT session; 3-10 s per call, so it is a heavy endpoint. `network.primary_interface` (`wlan0`) and `network.interfaces[]` with `type` (`ethernet` / `wifi`), `interface`, `carrier`, `signal_strength`, `signal_strength_max` (Wi-Fi: bars out of 5, e.g. 3/5; the unplugged ethernet entry reports 0/1). Also `comm` (per-device-class comm levels), `wireless_connection[]` (BLE) and `tariff`. The bar count was stable across repeated calls. The app uses it only for `wifi_strength` ("Wi-Fi strength", solar device): the interface named by `primary_interface` is the uplink (fallback: a Wi-Fi interface with carrier while no wired one has carrier), reported as `signal_strength / signal_strength_max` in percent (steps of 20). Read once per gateway runtime; re-read every slow poll only while the uplink is Wi-Fi.

### 3.4b `GET /admin/lib/wireless_display.json` - Wi-Fi scan (observed, not used)
Same gateway: 0.3-3 s. `current_network` { `ssid`, `status`, `ip_address`, `gateway_ip`, `ap_bssid`, `bars` } and `sites[]` (scan results: `mac` = BSSID, `ssid`, `bars`, `signal_level` in **dBm**, `frequency` MHz, security fields; `is_current_ssid` was always false). The dBm of the uplink is only available when the scan sample happens to include the connected BSSID: `sites` varied between 1 and 4 entries per call and the connected BSSID was missing in some. `current_network.bars` followed whichever same-SSID entry was in the scan (1 bar from a 5 GHz -84 dBm entry while connected at 2.4 GHz -60 dBm) and `ap_bssid` changed between calls, so neither is reliable. Observed bar mapping: -59/-60/-64 dBm = 3, -79 = 2, -84 = 1, -91/-92 = 0. `?site_info=0/1` made no difference. `/admin/lib/network_display.json` only describes the wired interface (ip, netmask, gateway, dhcp).

### 3.5 Other local endpoints in the Enphase brief (not used by the app)
* `GET /ivp/livedata/status` - live meter data in **milliwatts**: `meters.soc`, `enc_agg_soc`, `enc_agg_energy`, `acb_agg_soc`, `backup_soc`, `main_relay_state`, `gen_relay_state`, and `pv` / `storage` / `grid` / `load` / `generator` blocks with `agg_p_mw`, `agg_s_mva` (and per-phase `_ph_a/b/c_`). In the brief's sample, `pv` 329549 and `load` 108749 give `storage.agg_p_mw` = -220800: storage **negative while charging, positive while discharging**, which matches the raw `/ivp/ensemble/power` sign below. Also returns MQTT/connection state and counters.
  * Observed ([pull request #4](https://github.com/BramTops/Homey-EnphaseController/pull/4) of this repository, IQ Gateway Metered, 3-phase, firmware D8.3.5289, 2026-08-16; not independently confirmed): with `sc_stream` reporting `disabled` and the notice "Last available status data shown. Live stream not enabled.", the payload is still refreshed: polled every 15 s, `last_update` advanced by exactly 15 s with the per-phase values moving. The stream toggle controls the MQTT push, not the snapshot refresh. The call took 0.16-0.18 s for 3.6 kB, against 1.06-2.04 s for `/production.json` on the same gateway. Not used by the app: the per-phase PV and grid values it offers are already in the `channels` of `/ivp/meters/readings` (section 3.2), which the fast tier fetches anyway. Its `load` block is the one thing not available there, and the app derives that itself.
* `GET /ivp/meters/reports/consumption` - active/reactive/apparent power and cumulative energy of the load circuits (`cumulative` plus per-line `lines`, `reportType` `net-consumption`). Updates every 5 minutes.

---

## 4. Production control (local)

### 4.1 Power toggle (established)
* `GET` / `PUT https://<ip>/ivp/mod/603980032/mode/power`. GET returns `{ "powerForcedOff": false }`.
* PUT, `Content-Type: application/x-www-form-urlencoded`, JSON-text body: force off `{"length":1,"arr":[1]}`, normal `{"length":1,"arr":[0]}`.
* The app only reads or writes it with an installer/maintainer token.
* **Hourly re-enable (observed by earlier maintainers; not Enphase-documented):** the gateway syncs with Enphase Cloud at the top of each hour and the cloud default (production enabled) overwrites the local forced-off state. Poll the state and re-apply when the target is OFF.

### 4.2 Dynamic production/export limit, DPEL (established, undocumented by Enphase)
* `GET` / `POST https://<ip>/ivp/ss/dpel`. Requires an installer/maintainer token and a metered gateway; not functional on unmetered systems.
* POST JSON body: `{ "dynamic_pel_settings": { "enable", "export_limit", "limit_value_W", "slew_rate", "enable_dynamic_limiting": false }, "filename": "site_settings", "version": "00.00.01" }`. `export_limit` true limits net grid export; false limits absolute solar production. `limit_value_W` and `slew_rate` are sent as decimal numbers.
* The app uses a 0 W production limit as "off" on metered gateways instead of `powerForcedOff`. The reason (forced-off also opens the production contactor and is believed to cut battery/contactor communications) is an earlier maintainer finding, (unverified).
* Stability on firmware 7.x/8.x is (unverified); the app test-writes DPEL at pairing and restores the previous values.
* `/ivp/ss/der_settings` and `/ivp/ss/pcs_settings` (grid-profile limits) are listed in earlier notes but never called by the app: (unverified).

---

## 5. Storage: IQ Battery and Ensemble (local read)

Source for the two endpoints below: **observed in nklerk/nl.nielsdeklerk.enphase @728201bf on one D8 system** (two batteries, one IQ System Controller). Field lists are what that source reads or what its fixtures contain; other batteries, generations and firmware may differ.

### 5.1 `GET /ivp/ensemble/power` - live battery power (observed)
* Per-device list under the key `devices`, or the literal key **`devices:`** (with the colon) on the observed firmware. Handle both.
* Fixture keys per device: `serial_num`, `real_power_mw`, `apparent_power_mva`, `soc` (percent).
* **Unit:** `real_power_mw` is **milliwatts** (`-469000` = -469 W). Divide by 1000 for W.
* **Sign (raw): positive = discharging, negative = charging.** Confirmed by nklerk against the Enlighten live view once (raw -842 W = "charging 0.9 kW"); consistent with the Enphase brief's `livedata` sample (section 3.5).
* Not established: a watts-only field for older firmware. nklerk falls back to `realPower` and assumes watts (a guess, no real fixture). Earlier notes also list `real_power_w` under the *inventory* endpoint with the same sign, but no source shows it: (unverified).
* Aggregation: nklerk sums power over devices and averages `soc` unweighted. No per-battery capacity is read from this endpoint.

Per-unit values only: no per-phase battery power is reported here. Which phase an IQ Battery feeds on a 3-phase installation is not known to this app.

### 5.2 `GET /ivp/ensemble/inventory` - device inventory (observed)
Array of groups `{ "type": "...", "devices": [...] }`.
* `type: "ENCHARGE"` (IQ Battery) devices: `serial_num`, `percentFull` (state of charge, percent), `reported_enc_grid_state` (seen: `grid-tied`).
* `type: "ENPOWER"` (IQ System Controller) devices: `mains_oper_state` (seen: `closed`; `open` means off-grid), `Enpwr_grid_mode` (seen: `multimode-ongrid`).
* nklerk derives grid-tie status from ENPOWER first, then ENCHARGE; the off-grid values it tests for (`open`, `off-grid`/`island`) were not seen live.
* `type: "COLLAR"` (IQ Meter Collar), per pyenphase fixture `8.3.1598_collar`: `admin_state` (seen: `88`), `admin_state_str` (seen: `ENCMN_MDE_ON_GRID`; HA core maps `ENCMN_MDE_OFF_GRID` to off-grid), `grid_state` (seen: `on_grid`; HA options `on_grid`/`off_grid`/`synchronizing`), `mid_state` (seen: `close`; HA options `close`/`open`), `collar_state` (seen: `Installed`). HA core notes that `grid_state` does not follow real outages while `admin_state_str` does.
* `type: "C6 COMBINER CONTROLLER"`: `admin_state_str` (seen: `ENCMN_C6_CC_READY`), `fw_version`, `dmir_version`. No grid fields.
* Off-grid detection (`grid_status` and `alarm_off_grid` on the Grid device) uses ENPOWER, then COLLAR, and appears only when one of them is in the inventory. The inventory is then refreshed on the fast tick with a 20 s minimum interval (effectively 30 s at the default 15 s fast interval). No off-grid payload has been captured live yet.
* `GET /ivp/ensemble/relay`: defined in pyenphase but never parsed by it or by HA. Field contents unknown; not read by the app. pyenphase and HA use the same path to write the grid relay (section 5.5).
* ENPOWER `mains_admin_state` (`closed` / `open`): the relay position that was *requested*; HA's "Grid enabled" switch shows it. `mains_oper_state` is the position the relay is *actually* in, so off-grid detection reads `mains_oper_state`, not the admin state.
* **`percentFull` vs `soc` disagree in nklerk's own fixtures** (power `soc` 58 / 55 vs inventory `percentFull` 41 / 38 for the same two serials). Either they were captured at different times or the sources differ. Which is authoritative is unproven; do not mix them inside one aggregate.
* `part_num` (battery model, e.g. `830-00001-r01`; wanted to tell battery models apart) and `encharge_capacity` (per-unit capacity): not read by nklerk; (unverified on our hardware; used by pyenphase). Handle them as optional until a real fixture confirms them.
* Other fields from earlier notes, not read by nklerk (unverified): `installed`, `temperature`, `operating`, `communicating`, `device_status`, `last_rpt_date`.

### 5.3 Other storage endpoints (all unverified: listed in earlier notes, never called by the app)
* `GET /ivp/ensemble/status` - aggregate state: `agg_soc`, operating and grid state.
* `GET` / `POST /ivp/ensemble/dry_contacts` and `/ivp/ss/dry_contact_settings` - relays on the System Controller.
* `GET` / `PUT /admin/lib/tariff.json` - storage `mode` (`self-consumption`, `savings`, `backup`), `charge_from_grid`, `reserve_soc`.
* `GET` / `PUT` / `DELETE /admin/lib/acb_config.json` - legacy AC Battery (ACB) sleep/config.

### 5.4 Firmware limit on local battery writes
From IQ Gateway (Envoy) firmware 8.2.4225, local writes for storage mode, reserve SoC and charge-from-grid are rejected or ignored (BACKLOG research, July 2026, citing Home Assistant's `enphase_envoy` documentation). Treat local tariff/battery-setting endpoints as research references only; control goes through the cloud API (section 7).

### 5.5 `POST /ivp/ensemble/relay` - grid relay, go off-grid / on-grid (unverified)
Source: pyenphase `main` (`Envoy.go_off_grid()` / `go_on_grid()`, `URL_GRID_RELAY`) and the HA core `enphase_envoy` "Grid enabled" switch (`dev`), both checked 2026-12-11. Not yet tested on a live system.
* `POST https://<ip>/ivp/ensemble/relay`, `Content-Type: application/json`. Body `{"mains_admin_state": "open"}` disconnects the house from the grid (off-grid, on backup power); `{"mains_admin_state": "closed"}` reconnects it.
* Requires an IQ System Controller (`ENPOWER` in the inventory, section 5.2). pyenphase refuses the call without one, and HA only offers the switch then. No write endpoint is known for the IQ Meter Collar.
* Token type: neither source checks for an installer token, and HA normally runs with an owner token, so an owner token probably works (unverified). The response body is unknown; pyenphase parses it as JSON.
* After the write, HA refreshes its data; the switch reads `mains_admin_state == "closed"` from the inventory.
* The app maps this to Homey's `onoff` capability on the Grid device, added only when the inventory contains an ENPOWER. `onoff` shows `mains_admin_state` from the inventory. Switching only sends the request: the off-grid status keeps coming from the inventory (`mains_oper_state`, section 5.2), which the app re-reads right after the write. Reconnecting passes through synchronization with the grid, which can take a while.

---

## 6. IQ EV Charger

Summary of the July 2026 research (formerly in `BACKLOG.md`, removed there 2026-11-18); none of it is verified against a real charger. References: [Enphase API release notes](https://developer-v4.enphase.com/docs/release_notes), [Enphase developer plans](https://developer-v4.enphase.com/developer-plans), [Enphase installer plans](https://developer-v4.enphase.com/installer-plans), [IQ EV Charger 2 partner integrations](https://enphase.com/en-gb/download/iq-ev-charger-2-partner-integrations).
* **No local gateway REST API** for EV charger status or control is established. Do not assume it appears under `/ivp/ensemble/*`.
* **Cloud monitoring (Enphase API v4):** `GET /api/v4/systems/{system_id}/devices`, `GET /api/v4/systems/{system_id}/latest_telemetry`, `GET /api/v4/systems/{system_id}/{serial_no}/evse_telemetry` and `.../evse_lifetime`. Included in the Watt developer plan, subject to rate limits.
* **Control is partner-restricted** (EV Charger Control / VPP control are not a general homeowner API).
* **IQ EV Charger 2:** OCPP 1.6J/2.0.1 and local Modbus/TCP exist but need Enphase partner onboarding, owner authorization and charger configuration.
* Earlier notes listed `activations/{activation_id}/ev_charger/status|control` endpoints; no source supports them and BACKLOG does not repeat them. Disproven/unsupported, dropped.
* **Home Assistant (checked 2026-11-18):** neither `vincentwolsink/home_assistant_enphase_envoy_installer` (@ `ba0ada4`) nor pyenphase (the core `enphase_envoy` integration) reads charger state, sessions or control. pyenphase only exposes the `evse` CT (section 6.1). Its feature request, pyenphase issue #195 "Support Enphase EV Chargers", is open: the maintainer found the charger reports through the Enphase cloud or the IQ Energy Router (OCPP), not the gateway. They suggest pointing the charger at a Home Assistant OCPP server, which would probably break the Enphase app link and needs an installer to reconfigure the charger (unverified).

### 6.1 EVSE CT in `/ivp/meters` (observed, never seen enabled)
The only local EV data path found. It measures the charger circuit, not the charger itself: power and energy only, no state or session data.
* **Configuration:** a `measurementType: "evse"` entry in `/ivp/meters` (section 3.1), eid `704644864` in all pyenphase fixtures. It was `disabled` in every fixture; no sample with an enabled EVSE CT is known.
* **Readings:** the matching eid in `/ivp/meters/readings` (section 3.2) has the usual CT fields: `activePower`, `actEnergyDlvd` / `actEnergyRcvd` (Wh), `voltage`, `current`, `freq`, `channels[]`. `/production.json` has no EV section; this is the only local source.
* **Sign (pyenphase CT model, documentation only):** every CT faces the switchboard. `actEnergyDlvd` is energy towards the switchboard and `actEnergyRcvd` energy from the switchboard. Positive `activePower` flows towards the switchboard. For the EV charger, `actEnergyRcvd` is charging energy and `activePower` is negative while charging, so negate it for charger power. pyenphase says some CT positions in its model are still assumptions (unverified).
* **Hardware (Enphase IQ Combiner 6C datasheet and install guide, US):** the EV charger CT is not built in. The installer buys a CT-200-CLAMP or CT-200-SPLIT, clamps it on the charger's L2 line and wires it to the IQ Gateway (Envoy). The 6C supports only IQ 40/50/60 EV Chargers. Firmware 8.2.4378 release notes (US, Puerto Rico) add dynamic load balancing for the IQ EV Charger with an IQ Gateway (Envoy) or IQ Combiner.
* **Outside the US:** Enphase's European documentation connects EV chargers through the IQ Energy Router over OCPP, so EU systems are unlikely to have an EVSE CT (unverified). The phase layout of an EVSE CT on a 1- or 3-phase system is unknown; all fixtures are split-phase (`phaseCount: 2`).
* **Before using it:** get an `/ivp/meters` + `/ivp/meters/readings` dump from a system with the EVSE CT enabled, to confirm the sign and the `channels[]` layout. Read it only when its `/ivp/meters` entry is `enabled` (section 3.2).

---

## 7. Enphase Cloud API v4

Separate from the gateway JWT: needs an API key and OAuth 2.0 user authorization. Base URL `https://api.enphaseenergy.com/api/v4`.
* Monitoring: device inventory, latest and lifetime telemetry, site-level battery telemetry.
* Battery mode: `GET` / `PUT /api/v4/activations/{activation_id}/battery_mode` (added 2025). Earlier notes show a body `{ "battery_mode": "self-consumption" | "savings" | "backup", "reserve_soc": 20 }`; the exact schema is (unverified).
* Availability of reads and writes depends on the developer plan (earlier notes: reads on the Watt plan, writes on higher plans: unverified), account role, region and system configuration. Charge-from-grid and some profiles may be blocked by regulation, tariff or missing System Controller hardware.
