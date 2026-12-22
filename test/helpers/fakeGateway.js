'use strict';

const https = require('https');
const { httpsAgent } = require('../../lib/EnvoyAuth');

// Real TLS server standing in for the gateway, so tests see exactly what goes over the wire. The app always connects
// to port 443; connections of the shared agent are redirected to the server's random port.

// Self-signed throwaway certificates, used only here.
const CERTIFICATES = [
  {
    key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgzxjp2aQFcBzP0F+i
9I2hWsbD+aPBWEImdiTwLINjfIOhRANCAAQYN1CxdRz0o31XbXrF7xgpIcJm+FdI
Fo6m5dsPHZiGAfSxGyZ0+wF2ceCKiJCjyRUd7YykPH7Wq33En6JRz3lx
-----END PRIVATE KEY-----`,
    cert: `-----BEGIN CERTIFICATE-----
MIIBiDCCAS+gAwIBAgIUSHDcfeO6iOHEp77TNs3iNGXc1vEwCgYIKoZIzj0EAwIw
GTEXMBUGA1UEAwwOdGVzdC1nYXRld2F5LTEwIBcNMjYxMjIyMjE0MDI5WhgPMjEy
NjExMjgyMTQwMjlaMBkxFzAVBgNVBAMMDnRlc3QtZ2F0ZXdheS0xMFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAEGDdQsXUc9KN9V216xe8YKSHCZvhXSBaOpuXbDx2Y
hgH0sRsmdPsBdnHgioiQo8kVHe2MpDx+1qt9xJ+iUc95caNTMFEwHQYDVR0OBBYE
FPSnD7hOcurWtyc05rgkzcipI3Y2MB8GA1UdIwQYMBaAFPSnD7hOcurWtyc05rgk
zcipI3Y2MA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRwAwRAIgSfE9EFS6
TEHAVLy4pzGAldpB8dwYib9rO6SQdGC2MwcCICUFfiGmYofdx7PRgtxcQh3Y0wTs
hCEQUP2sXzY6Qvqr
-----END CERTIFICATE-----`,
  },
  {
    key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgEwnTrwlftBjvkwQk
o62FpDl++OG0vTK2i0TR0CMpuoGhRANCAAT8HcAvHq4rrrF4WEq7X1v5qB8nvMif
sR2OtAX4Qzj3UORNT8T6pO/97EKkm2lkJA8PmD4Mf/GtM0Crn+DDuZQg
-----END PRIVATE KEY-----`,
    cert: `-----BEGIN CERTIFICATE-----
MIIBiDCCAS+gAwIBAgIUDp5OhOS3Wg8M+otgyvx4+MlCq/AwCgYIKoZIzj0EAwIw
GTEXMBUGA1UEAwwOdGVzdC1nYXRld2F5LTIwIBcNMjYxMjIyMjE0MDI5WhgPMjEy
NjExMjgyMTQwMjlaMBkxFzAVBgNVBAMMDnRlc3QtZ2F0ZXdheS0yMFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAE/B3ALx6uK66xeFhKu19b+agfJ7zIn7EdjrQF+EM4
91DkTU/E+qTv/exCpJtpZCQPD5g+DH/xrTNAq5/gw7mUIKNTMFEwHQYDVR0OBBYE
FMRVJzf/RuGil32bpZy4Ahj4pr9dMB8GA1UdIwQYMBaAFMRVJzf/RuGil32bpZy4
Ahj4pr9dMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRwAwRAIgTWpjqE0f
NvvLybYYG1QKM4T6pjtj2e5bBQzPhRpKcLICIA/OaeilrwS7S9ZR9OAgYcaTH4ff
5GVk4f/zb3MJrr1O
-----END CERTIFICATE-----`,
  },
];

const IP = '127.0.0.1';

/**
 * Runs `fn(gateway)` against a gateway whose /info.xml reports `serial`.
 * `gateway.requests` lists { path, authorization } of every request; `gateway.routes[path] = (req, res) => ...`
 * overrides a response; `gateway.useCertificate(index)` replaces the certificate and drops open connections.
 */
async function withGateway({ serial, certificate = 0 }, fn) {
  const requests = [];
  const routes = {
    '/info.xml': (req, res) => res.end(`<envoy_info><device><sn>${serial}</sn></device></envoy_info>`),
    '/auth/check_jwt': (req, res) => {
      res.setHeader('Set-Cookie', 'sessionId=test');
      res.end('valid');
    },
  };
  const server = https.createServer(CERTIFICATES[certificate], (req, res) => {
    requests.push({ path: req.url, authorization: req.headers.authorization || null });
    if (routes[req.url]) {
      routes[req.url](req, res);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise((resolve) => {
    server.listen(0, IP, resolve);
  });
  const { port } = server.address();

  const { createConnection } = httpsAgent;
  httpsAgent.createConnection = function redirect(options, ...rest) {
    return createConnection.call(this, { ...options, port }, ...rest);
  };
  try {
    return await fn({
      ip: IP,
      requests,
      routes,
      useCertificate(index) {
        server.setSecureContext(CERTIFICATES[index]);
        httpsAgent.destroy();
      },
    });
  } finally {
    httpsAgent.createConnection = createConnection;
    httpsAgent.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  }
}

module.exports = { withGateway };
