'use strict';

const dgram = require('dgram');

const LINK_LOCAL_IPV6_RE = /^fe80:/i;

/**
 * Direct mDNS scanning fallback via raw UDP sockets to bypass Homey's built-in discovery limitations.
 * Performs dual-stack IPv4 and IPv6 queries in parallel to support diverse network setups.
 * Prefers IPv4 over routeable IPv6 and skips link-local IPv6 (fe80::), which Node cannot fetch without a scope id.
 * Fallback only: Homey's discovery strategy stays primary, but it can be slow or miss the gateway on VLAN,
 * mesh and dual-stack networks.
 *
 * @param {Function} log - Logger
 * @param {Function} error - Error logger
 * @param {Object} [homey] - Homey instance (uses homey.setTimeout when available)
 * @param {Object} [options]
 * @param {string|null} [options.targetSerial=null] - When set, only accept responses carrying this 12-digit serial
 * @param {number} [options.timeoutMs=2500] - Scan timeout in milliseconds
 * @returns {Promise<{ ip: string, serial: string }|null>}
 */
function scanMdnsDirect(log, error, homey, { targetSerial = null, timeoutMs = 2500 } = {}) {
  return new Promise((resolve) => {
    log(`Starting direct dual-stack mDNS scan fallback${targetSerial ? ` (target SN ${targetSerial})` : ''}...`);

    let clientV4;
    let clientV6;
    let resolved = false;
    let fallbackIpv6 = null;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        if (homey) {
          homey.clearTimeout(timer);
        } else {
          clearTimeout(timer);
        }
        timer = null;
      }
      if (clientV4) {
        try {
          clientV4.close();
        } catch (e) {}
      }
      if (clientV6) {
        try {
          clientV6.close();
        } catch (e) {}
      }
    };

    const finish = (result) => {
      if (resolved) return;
      resolved = true;
      cleanup();
      resolve(result);
    };

    const handleMessage = (msg, rinfo, family) => {
      try {
        const cleanStr = msg.toString('ascii').replace(/[^a-zA-Z0-9\-_=. \s]/g, '.');
        log(`Direct mDNS scan [${family}] received response from [${rinfo.address}]:${rinfo.port}`);

        const serialMatches = cleanStr.match(/\b\d{12}\b/g);
        if (!serialMatches) return;

        const serial = targetSerial
          ? serialMatches.find((s) => s === targetSerial)
          : serialMatches[0];
        if (!serial) {
          log(`Direct mDNS scan [${family}] ignored response for other serial(s): ${serialMatches.join(', ')}`);
          return;
        }

        const ip = String(rinfo.address || '').split('%')[0];
        if (!ip || LINK_LOCAL_IPV6_RE.test(ip)) {
          log(`Direct mDNS scan [${family}] skipped link-local/unusable address "${rinfo.address}" for SN ${serial}`);
          return;
        }

        if (!ip.includes(':')) {
          log(`Direct mDNS scan [${family}] resolved: IP="${ip}", Serial="${serial}"`);
          finish({ ip, serial });
        } else if (!fallbackIpv6) {
          // Keep routeable IPv6 as fallback while giving IPv4 a chance to answer before timeout
          log(`Direct mDNS scan [${family}] recorded IPv6 fallback: IP="${ip}", Serial="${serial}"`);
          fallbackIpv6 = { ip, serial };
        }
      } catch (err) {
        error(`Error parsing direct mDNS [${family}] response:`, err.message);
      }
    };

    // Construct standard PTR query for _enphase-envoy._tcp.local
    const serviceName = '_enphase-envoy._tcp.local';
    const header = Buffer.alloc(12);
    header.writeUInt16BE(1, 4); // Questions count = 1

    const labels = serviceName.split('.');
    const parts = [];
    for (const label of labels) {
      const buf = Buffer.alloc(1 + label.length);
      buf.writeUInt8(label.length, 0);
      buf.write(label, 1);
      parts.push(buf);
    }
    const qname = Buffer.concat([...parts, Buffer.from([0])]);
    const qtypeClass = Buffer.alloc(4);
    qtypeClass.writeUInt16BE(12, 0); // QTYPE = PTR (12)
    qtypeClass.writeUInt16BE(1, 2); // QCLASS = IN (1)

    const query = Buffer.concat([header, qname, qtypeClass]);

    // Setup IPv4 client (Multicast IP: 224.0.0.251)
    try {
      clientV4 = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      clientV4.on('message', (msg, rinfo) => handleMessage(msg, rinfo, 'IPv4'));
      clientV4.on('error', (err) => {
        error('Direct mDNS IPv4 socket error:', err.message);
      });
      clientV4.bind(0, () => {
        try {
          clientV4.send(query, 0, query.length, 5353, '224.0.0.251');
        } catch (err) {
          error('Failed to send direct IPv4 mDNS query:', err.message);
        }
      });
    } catch (err) {
      error('Failed to create udp4 socket:', err.message);
    }

    // Setup IPv6 client (Multicast IP: ff02::fb)
    try {
      clientV6 = dgram.createSocket({ type: 'udp6', reuseAddr: true });
      clientV6.on('message', (msg, rinfo) => handleMessage(msg, rinfo, 'IPv6'));
      clientV6.on('error', (err) => {
        error('Direct mDNS IPv6 socket error:', err.message);
      });
      clientV6.bind(0, () => {
        try {
          clientV6.send(query, 0, query.length, 5353, 'ff02::fb');
        } catch (err) {
          error('Failed to send direct IPv6 mDNS query:', err.message);
        }
      });
    } catch (err) {
      error('Failed to create udp6 socket:', err.message);
    }

    const timerCallback = () => {
      if (!resolved) {
        if (fallbackIpv6) {
          log(`Direct mDNS scan [IPv6] resolved fallback: IP="${fallbackIpv6.ip}", Serial="${fallbackIpv6.serial}"`);
          finish(fallbackIpv6);
        } else {
          log('Direct mDNS scan timeout.');
          finish(null);
        }
      }
    };

    if (homey) {
      timer = homey.setTimeout(timerCallback, timeoutMs);
    } else {
      // eslint-disable-next-line homey-app/global-timers
      timer = setTimeout(timerCallback, timeoutMs);
    }
  });
}

module.exports = { scanMdnsDirect };
