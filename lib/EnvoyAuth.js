'use strict';

const https = require('https');
const fetch = require('node-fetch');

// Custom agent to bypass self-signed certificate validation on Envoy.
// Configured with keepAlive to reuse TCP/TLS sockets: TLS handshakes are CPU-heavy on the gateway.
// Includes a 4-second idle socket timeout so connections are recycled right after a poll: the gateway only
// has a few concurrent connection slots, and idle keep-alive sockets would starve other clients
// (Enphase app, Home Assistant) and cause timeouts.
const httpsAgent = new https.Agent({
  rejectUnauthorized: false,
  keepAlive: true,
  keepAliveMsecs: 1000,
  timeout: 4000,
});

// Certificate fingerprint of the last completed TLS handshake per host, read by EnvoyApi._trackCertificate().
const certificateFingerprints = new Map();
httpsAgent.createConnection = function createConnection(options, ...rest) {
  const socket = https.Agent.prototype.createConnection.call(this, options, ...rest);
  socket.once('secureConnect', () => {
    const { fingerprint256 } = socket.getPeerCertificate() || {};
    if (fingerprint256) certificateFingerprints.set(options.host, fingerprint256);
  });
  return socket;
};

// After a failed cloud login, getToken() rethrows the failure for this long without contacting the cloud.
// Explicit fetchNewToken() calls (pairing, settings validation) bypass it.
const LOGIN_BACKOFF_MS = 120000;

/**
 * Cloud JWT login, local token verification and the local session-cookie cache.
 * The only place that handles credentials, the TLS agent and session cookies: device and driver code never touches
 * them and reaches the gateway through EnvoyApi (via the app) instead.
 */
class EnvoyAuth {
  constructor({
    log, userEmail, password, envoySerial, envoyIp, initialToken, onTokenUpdated,
  }) {
    // eslint-disable-next-line no-console
    this.log = log || console.log;
    this.userEmail = userEmail;
    this.password = password;
    this.envoySerial = envoySerial;
    this.envoyIp = envoyIp;
    this.token = initialToken || null;
    this.onTokenUpdated = onTokenUpdated || (() => { });
    this.sessionCookie = null; // Cached to prevent gateway session-slot eviction tug-of-war
    this._tokenPromise = null;
    this._cookiePromise = null;
    this._loginFailure = null;
  }

  resetLoginBackoff() {
    this._loginFailure = null;
  }

  // Runtime connections use raw IPs only: `envoy.local`/mDNS hostnames proved unreliable
  // (no hostname resolution on Homey Pro, blocked multicast on VLAN/mesh networks).
  getFormattedHost() {
    if (this.envoyIp && this.envoyIp.includes(':') && !this.envoyIp.startsWith('[') && !this.envoyIp.endsWith(']')) {
      return `[${this.envoyIp}]`;
    }
    return this.envoyIp;
  }

  // Reuses the stored token until its `exp` passes so cloud logins (rate-limited, lockout risk) stay rare.
  async getToken() {
    if (this.token && this.validateToken(this.token)) {
      return this.token;
    }

    // Parallel requests (fast tier, slow tier, background reads) share one cloud login. The in-flight promise is
    // always released (finally), so a failed login never blocks a later retry.
    if (this._tokenPromise) return this._tokenPromise;

    // After a failed login, rethrow the cached error for a while instead of hitting the cloud on every poll tick
    // (account lockout risk). The stored JWT is never touched by this.
    if (this._loginFailure && Date.now() - this._loginFailure.at < LOGIN_BACKOFF_MS) {
      throw this._loginFailure.error;
    }

    const promise = (async () => {
      this.log('Enphase JWT token is missing or expired. Fetching a new one...');
      let newToken;
      try {
        newToken = await this.fetchNewToken();
      } catch (err) {
        this._loginFailure = { at: Date.now(), error: err };
        throw err;
      }
      this._loginFailure = null;
      this.token = newToken;

      // Notify listener (device) to persist the new token. Detached: the callback may do slow work of its own
      // (role probes through this same client), which must never hold up the callers sharing this promise.
      Promise.resolve().then(() => this.onTokenUpdated(newToken)).catch((err) => {
        this.log('Error triggering token updated callback:', err.message);
      });

      return newToken;
    })();
    this._tokenPromise = promise;

    try {
      return await promise;
    } finally {
      if (this._tokenPromise === promise) this._tokenPromise = null;
    }
  }

  // Lifetime depends on account role (Enphase brief): System Owner = 1 year, Installer = 12 hours.
  // Only `exp` is checked; the lifetime itself is never assumed.
  validateToken(token) {
    if (!token) return false;

    try {
      const parts = token.split('.');
      if (parts.length < 2) return false;

      const base64Url = parts[1];
      const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
      const jsonPayload = Buffer.from(base64, 'base64').toString();
      const payload = JSON.parse(jsonPayload);

      const currentTime = Math.floor(Date.now() / 1000);
      if (payload.exp && payload.exp < currentTime) {
        this.log(`Token expired at ${new Date(payload.exp * 1000).toISOString()}`);
        return false;
      }

      // No success log: this runs before every request and would flood the log on the fast tier.
      return true;
    } catch (err) {
      this.log('Token decoding failed. Token may be malformed:', err.message);
      return false;
    }
  }

  evaluateTokenRole(token) {
    if (!token) return { token: null, isMaintainer: false, exp: 0 };

    try {
      const parts = token.split('.');
      if (parts.length < 2) return { token, isMaintainer: false, exp: 0 };

      const base64Url = parts[1];
      const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
      const jsonPayload = Buffer.from(base64, 'base64').toString();
      const payload = JSON.parse(jsonPayload);

      const { enphaseUser } = payload;
      const roles = payload.roles || [];
      const isMaintainer = enphaseUser === 'installer'
        || enphaseUser === 'maintainer'
        || roles.includes('installer')
        || roles.includes('maintainer');

      return {
        token,
        isMaintainer,
        exp: payload.exp || 0,
      };
    } catch (err) {
      this.log('Failed to parse token role during evaluation:', err.message);
      return { token, isMaintainer: false, exp: 0 };
    }
  }

  async fetchNewTokenViaApi() {
    this.log('Starting API token retrieval path from Enphase Cloud...');

    const loginParams = new URLSearchParams();
    loginParams.append('user[email]', this.userEmail);
    loginParams.append('user[password]', this.password);

    this.log('Logging into Enlighten API...');
    const loginRes = await fetch('https://enlighten.enphaseenergy.com/login/login.json', {
      method: 'POST',
      body: loginParams,
      timeout: 60000,
    });

    if (!loginRes.ok) {
      throw new Error(`Enphase API login failed. Status: ${loginRes.status}`);
    }

    const loginData = await loginRes.json();
    if (!loginData.session_id) {
      throw new Error('Enphase login did not return a session_id. Please verify email and password.');
    }
    this.log('API Login successful, Session ID obtained.');

    this.log(`Requesting Entrez API token for gateway: ${this.envoySerial}...`);
    const tokenRes = await fetch('https://entrez.enphaseenergy.com/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: loginData.session_id,
        serial_num: this.envoySerial,
        username: this.userEmail,
      }),
      timeout: 60000,
    });

    if (!tokenRes.ok) {
      throw new Error(`Entrez API Token retrieval failed. Status: ${tokenRes.status}`);
    }

    const token = await tokenRes.text();
    if (!token || token.trim() === '' || token.includes('Error')) {
      throw new Error(`Entrez API token response is invalid: ${token}`);
    }

    this.log('New token successfully retrieved from Enphase Cloud API.');
    return token.trim();
  }

  async fetchNewTokenViaPortal() {
    this.log('Starting portal scraping token retrieval from Enphase Entrez portal...');

    this.log('Loading Entrez login main page...');
    const mainPageRes = await fetch('https://entrez.enphaseenergy.com/login_main_page', {
      method: 'GET',
      headers: {
        'User-Agent': 'Homey-EnphaseController',
      },
      timeout: 60000,
    });

    if (!mainPageRes.ok) {
      throw new Error(`Failed to load Entrez login main page. Status: ${mainPageRes.status}`);
    }

    const mainPageHtml = await mainPageRes.text();
    const initialCookies = mainPageRes.headers.raw()['set-cookie'] || [];
    const mainPageCsrfMatch = mainPageHtml.match(/name="_csrf"\s+value="([^"]+)"/i);
    let csrfToken = mainPageCsrfMatch ? mainPageCsrfMatch[1] : null;
    if (!csrfToken) {
      throw new Error('Failed to parse CSRF token from Enphase Entrez login main page.');
    }

    const allCookies = new Map();
    initialCookies.forEach((c) => {
      const parts = c.split(';')[0].split('=');
      if (parts.length >= 2) {
        allCookies.set(parts[0].trim(), parts.slice(1).join('=').trim());
      }
    });

    const getCookieHeader = () => Array.from(allCookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');

    const loginParams = new URLSearchParams();
    loginParams.append('username', this.userEmail);
    loginParams.append('password', this.password);
    loginParams.append('_csrf', csrfToken);
    loginParams.append('authFlow', 'entrezSession');

    this.log('Logging into Entrez portal...');
    const loginRes = await fetch('https://entrez.enphaseenergy.com/login', {
      method: 'POST',
      headers: {
        Cookie: getCookieHeader(),
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'Homey-EnphaseController',
        Referer: 'https://entrez.enphaseenergy.com/login_main_page',
      },
      body: loginParams,
      redirect: 'manual', // Intercept redirect to capture set-cookie headers
      timeout: 60000,
    });

    // Consume body immediately to release socket
    let bodyText = '';
    try {
      bodyText = await loginRes.text();
    } catch (err) {
      this.log(`Failed to read login response body: ${err.message}`);
    }

    const postCsrfMatch = bodyText.match(/name="_csrf"\s+value="([^"]+)"/i);
    if (postCsrfMatch) {
      csrfToken = postCsrfMatch[1];
      this.log('Successfully retrieved updated CSRF token from login response body.');
    }

    const isRedirect = loginRes.status >= 300 && loginRes.status < 400;
    const isSuccess200 = loginRes.status === 200 && !bodyText.includes('Wrong username or password') && !bodyText.includes('Invalid credentials');

    if (!isRedirect && !isSuccess200) {
      const errorMatch = bodyText.match(/class="[^"]*error[^"]*"[^>]*>([\s\S]*?)<\/(?:p|div)>/i)
        || bodyText.match(/class="[^"]*alert[^"]*"[^>]*>([\s\S]*?)<\/(?:p|div)>/i);
      const errMsg = errorMatch ? errorMatch[1].trim() : 'Unknown error or invalid credentials';
      this.log(`Entrez portal login failed. Server responded with status: ${loginRes.status}. Details: ${errMsg}`);
      return null;
    }

    const postCookies = loginRes.headers.raw()['set-cookie'] || [];
    postCookies.forEach((c) => {
      const parts = c.split(';')[0].split('=');
      if (parts.length >= 2) {
        allCookies.set(parts[0].trim(), parts.slice(1).join('=').trim());
      }
    });

    const cookieHeader = getCookieHeader();
    if (!cookieHeader) {
      throw new Error('Entrez portal login failed: No session cookies returned. Please verify credentials.');
    }

    // GET /entrez_tokens can return 500 on standard System Owner accounts; fall back to the login CSRF token
    // and the Envoy serial as Site name when that happens.
    this.log('Loading Entrez token form page...');
    let siteName = this.envoySerial;
    let formRes;

    try {
      formRes = await fetch('https://entrez.enphaseenergy.com/entrez_tokens', {
        method: 'GET',
        headers: {
          Cookie: cookieHeader,
          'User-Agent': 'Homey-EnphaseController',
          Referer: 'https://entrez.enphaseenergy.com/login_main_page',
        },
        timeout: 60000,
      });

      if (formRes.ok) {
        const html = await formRes.text();

        const csrfMatch = html.match(/name="_csrf"\s+value="([^"]+)"/i);
        if (csrfMatch) {
          csrfToken = csrfMatch[1];
          this.log('Successfully retrieved CSRF token.');
        }

        this.log(`Auto-detecting Site Name for Envoy Serial Number ${this.envoySerial}...`);
        const siteRegex = new RegExp(`value="([^"]+)"[^>]*>[^<]*${this.envoySerial}`, 'i');
        const siteMatch = html.match(siteRegex);
        if (siteMatch) {
          siteName = siteMatch[1];
          this.log(`Auto-discovered Site Name linked to serial: "${siteName}"`);
        } else {
          const defaultSiteMatch = html.match(/name="Site"\s+value="([^"]+)"/i);
          if (defaultSiteMatch) {
            siteName = defaultSiteMatch[1];
            this.log(`Using default pre-filled Site Name from form: "${siteName}"`);
          } else {
            this.log(`Site Name not found in option dropdown, falling back to Envoy Serial: "${siteName}"`);
          }
        }
      } else {
        this.log(`Entrez token form page returned status ${formRes.status}. Proceeding to token generation POST with fallback Site and CSRF token.`);
      }
    } catch (err) {
      this.log(`Failed to load Entrez token form page: ${err.message}. Proceeding to token generation POST with fallback Site and CSRF token.`);
    }

    this.log('Submitting Entrez token generation request...');
    const tokenParams = new URLSearchParams();
    tokenParams.append('serialNum', this.envoySerial);
    tokenParams.append('Site', siteName);
    tokenParams.append('_csrf', csrfToken);

    const tokenRes = await fetch('https://entrez.enphaseenergy.com/entrez_tokens', {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'Homey-EnphaseController',
        Referer: 'https://entrez.enphaseenergy.com/entrez_tokens',
      },
      body: tokenParams,
      timeout: 60000,
    });

    if (!tokenRes.ok) {
      throw new Error(`Token generation via portal failed. Status: ${tokenRes.status}`);
    }

    const responseHtml = await tokenRes.text();

    const tokenMatch = responseHtml.match(/id="[^"]*JWT[^"]*"[^>]*>([^<]+)<\/textarea>/i);
    const token = tokenMatch ? tokenMatch[1].trim() : null;

    if (!token || token.includes('Error')) {
      throw new Error(`Entrez portal returned an invalid token response: ${token || 'Empty'}`);
    }

    this.log('New token successfully retrieved from Enphase Entrez Portal.');
    return token;
  }

  // Why two paths: the JSON API path can return a System Owner token even for installer accounts, while the
  // Entrez portal form can yield the Installer/Maintainer token needed for production control (power mode, DPEL).
  // Failures here are cloud-side; local failures must never discard a stored token (see getSessionCookie).
  async fetchNewToken() {
    this.log('Orchestrating dual-path token retrieval from Enphase Cloud...');

    let apiResult = null;
    let apiRejected = false;
    try {
      apiResult = await this.fetchNewTokenViaApi();
    } catch (err) {
      apiRejected = err.message.includes('Status: 401'); // Enlighten answers a wrong email/password with 401
      this.log(`API token retrieval path failed: ${err.message}`);
    }

    if (apiResult) {
      const decodedApi = this.evaluateTokenRole(apiResult);
      if (decodedApi.isMaintainer) {
        this.log('API token has Maintainer/Installer privileges. Skipping portal scraping path.');
        return apiResult;
      }
    }

    let portalResult = null;
    try {
      portalResult = await this.fetchNewTokenViaPortal();
    } catch (err) {
      this.log(`Portal scraping token retrieval path failed: ${err.message}`);
    }

    if (!apiResult && !portalResult) {
      if (apiRejected) {
        throw Object.assign(new Error('Enphase did not accept this email address and password.'), { code: EnvoyAuth.CREDENTIALS_REJECTED });
      }
      throw new Error('Both Enphase Cloud token acquisition paths failed. Please verify credentials and network connection.');
    }

    const decodedApi = this.evaluateTokenRole(apiResult);
    const decodedPortal = this.evaluateTokenRole(portalResult);

    this.log(`Token Evaluation - API Path: [Is Maintainer: ${decodedApi.isMaintainer}], Portal Path: [Is Maintainer: ${decodedPortal.isMaintainer}]`);

    if (decodedPortal.token && decodedPortal.isMaintainer && !decodedApi.isMaintainer) {
      this.log('Success: Portal token upgraded access level to Maintainer/Installer. Selecting Portal Token.');
      return decodedPortal.token;
    }

    if (decodedApi.token) {
      this.log('Selecting API Token.');
      return decodedApi.token;
    }

    this.log('Selecting Portal Token as API token was unavailable.');
    return decodedPortal.token;
  }

  // Local requests send both Bearer JWT and session cookie. Cached because the gateway keeps few sessions
  // (re-running check_jwt per request evicts other sessions). Local failures never invalidate the JWT.
  async getSessionCookie(token, forceRefresh = false) {
    if (this.sessionCookie && !forceRefresh) {
      return this.sessionCookie;
    }

    // Parallel callers (initial or forced) share one check_jwt call; released in finally so a failure can be retried.
    if (this._cookiePromise) return this._cookiePromise;

    // A forced refresh drops the stale cookie first so a failed refresh is not followed by reuse of the dead session.
    if (forceRefresh) this.sessionCookie = null;

    const promise = this._fetchSessionCookie(token);
    this._cookiePromise = promise;
    try {
      return await promise;
    } finally {
      if (this._cookiePromise === promise) this._cookiePromise = null;
    }
  }

  // Avoids stampeding check_jwt on parallel 401s: if another request already cached a newer cookie, reuse it.
  async refreshSessionCookie(token, usedCookie) {
    if (this.sessionCookie && usedCookie && this.sessionCookie !== usedCookie) {
      return this.sessionCookie;
    }
    return this.getSessionCookie(token, true);
  }

  async _fetchSessionCookie(token) {
    const host = this.getFormattedHost();
    const authUrl = `https://${host}/auth/check_jwt`;
    this.log(`Validating JWT with local Envoy at ${host}...`);

    const authResponse = await fetch(authUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      agent: httpsAgent,
      timeout: 15000,
    });

    let bodyText = '';
    try {
      bodyText = await authResponse.text();
    } catch (err) {
      // ignore
    }

    if (!authResponse.ok) {
      throw new Error(`Local auth check failed. Status: ${authResponse.status}. Body: ${bodyText}`);
    }

    const cookie = authResponse.headers.get('set-cookie');
    if (!cookie) {
      throw new Error('Local auth succeeded but no session cookie was returned.');
    }

    this.log('Local auth successful. Session cookie received and cached.');
    this.sessionCookie = cookie;
    return cookie;
  }
}

EnvoyAuth.httpsAgent = httpsAgent;
EnvoyAuth.certificateFingerprints = certificateFingerprints;
// Error code of a rejected email/password, so screens can show a translated message instead of err.message.
EnvoyAuth.CREDENTIALS_REJECTED = 'CREDENTIALS_REJECTED';

module.exports = EnvoyAuth;
