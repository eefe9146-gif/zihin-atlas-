'use strict';
const { createHmac, randomBytes, scryptSync, timingSafeEqual } = require('node:crypto');
const ORIGIN = 'https://zihin-atlas.onrender.com';
const COOKIE = '__Host-atlas-pin';
const TTL = 60 * 60 * 12;
const WINDOW = 15 * 60 * 1000;
const PER_VISITOR = 6;
const TOTAL = 48;
const RETIRE_SW = `self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()));
self.addEventListener('activate',e=>e.waitUntil((async()=>{
 for(const key of await caches.keys()) if(key.startsWith('za-shell-') || key==='za-downloads-v1') await caches.delete(key);
 await self.clients.claim();
 await self.registration.unregister();
})()));`;

function parseConfig(value) {
  if (!/^v1:[a-f0-9]{32}:[a-f0-9]{64}:[a-f0-9]{64}$/.test(value || '')) return null;
  const [, salt, target, signing] = value.split(':');
  return { salt: Buffer.from(salt, 'hex'), target: Buffer.from(target, 'hex'), signing: Buffer.from(signing, 'hex') };
}
function createGate(value, options = {}) {
  const config = parseConfig(value);
  const origin = options.origin || ORIGIN;
  const now = options.now || Date.now;
  const failures = new Map();
  let total = { count: 0, end: 0 };
  const sig = input => createHmac('sha256', config.signing).update(input).digest('base64url');
  const cookieOpts = { secure: true, httpOnly: true, sameSite: 'lax', path: '/' };
  function accepts(request) {
    if (!config) return false;
    const session = String(request.headers.cookie || '').split(/;\s*/).find(x => x.startsWith(COOKIE + '='));
    if (!session) return false;
    const token = session.slice(COOKIE.length + 1);
    const m = /^(\d{10})\.([a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/.exec(token);
    if (!m) return false;
    const expires = Number(m[1]);
    const seconds = Math.floor(now() / 1000);
    if (expires <= seconds || expires > seconds + TTL) return false;
    return timingSafeEqual(Buffer.from(sig(m[1] + '.' + m[2])), Buffer.from(m[3]));
  }
  function loginHtml(res, code, message = '') {
    const messageHtml = message ? '<p role="alert">' + message + '</p>' : '';
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    return res.status(code).type('html').send(`<!doctype html><html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Zihin Atlası · PIN</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#101521;color:#f3f5fb;font:1rem/1.6 system-ui,sans-serif;padding:1.1rem;box-sizing:border-box}main{max-width:26rem;width:100%;box-sizing:border-box;background:#192237;padding:1.5rem;border:1px solid #415471;border-radius:18px}h1{margin:0}label{display:block}input,button{font:inherit;padding:.75rem;width:100%;box-sizing:border-box;border-radius:8px;margin:.35rem 0 1rem}input{border:1px solid #91a3bd;background:#101521;color:#f3f5fb}button{border:0;background:#9ff0dd;color:#101521;font-weight:700}[role=alert]{color:#ffbaba}:focus-visible{outline:3px solid #9ff0dd;outline-offset:3px}</style><main><h1>Zihin Atlası</h1><p>Devam etmek için 6 haneli site PIN’ini gir.</p>${messageHtml}<form method="post" action="/__atlas/unlock"><label for="atlas-pin">Site PIN’i</label><input id="atlas-pin" name="pin" type="password" inputmode="numeric" maxlength="6" minlength="6" pattern="[0-9]{6}" autocomplete="current-password" required><button type="submit">Siteyi aç</button></form></main></html>`);
  }
  function install(app, express) {
    app.set('trust proxy', 1);
    app.use((req, res, next) => {
      if (req.path === '/health') return next();
      res.set({'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow','X-Content-Type-Options':'nosniff'});
      if (req.path === '/atlas-sw.js' && ['GET','HEAD'].includes(req.method)) return res.type('application/javascript').send(RETIRE_SW);
      if (req.method === 'POST' && req.path === '/__atlas/unlock') return next();
      if (!config) return res.status(503).type('text').send('Zihin Atlası giriş ayarı henüz tamamlanmadı.');
      if (accepts(req)) return next();
      if (['GET', 'HEAD'].includes(req.method) && req.accepts('html') && (req.path === '/' || req.headers['sec-fetch-mode'] === 'navigate')) return loginHtml(res, 401);
      return res.status(401).json({ error: 'Önce site PIN’i ile giriş yap.' });
    });
    app.post('/__atlas/unlock', express.urlencoded({ extended:false, limit:'512b', parameterLimit:2 }), (req, res) => {
      if (!config) return res.status(503).type('text').send('Giriş ayarı tamamlanmadı.');
      if (req.headers.origin !== origin) return res.sendStatus(403);
      const stamp = now();
      if (stamp >= total.end) total = { count:0, end:stamp + WINDOW };
      if (total.count >= TOTAL) {
        res.set('Retry-After', String(Math.ceil((total.end - stamp) / 1000)));
        return loginHtml(res, 429, 'Çok fazla deneme. Biraz bekleyip tekrar dene.');
      }
      const visitor = req.ip || req.socket.remoteAddress || 'unknown';
      if (failures.size > 1000) for (const [key, value] of failures) if (value.end <= stamp) failures.delete(key);
      let fail = failures.get(visitor);
      if (!fail || fail.end <= stamp) fail = { count:0, end:stamp + WINDOW };
      if (fail.count >= PER_VISITOR) {
        res.set('Retry-After', String(Math.ceil((fail.end - stamp) / 1000)));
        return loginHtml(res, 429, 'Çok fazla deneme. Biraz bekleyip tekrar dene.');
      }
      const guess = req.body?.pin;
      const valid = typeof guess === 'string' && /^\d{6}$/.test(guess) && timingSafeEqual(scryptSync(guess, config.salt, 32), config.target);
      if (!valid) {
        fail.count++;
        total.count++;
        failures.set(visitor, fail);
        return loginHtml(res, 401, 'PIN yanlış.');
      }
      failures.delete(visitor);
      const id = String(Math.floor(stamp / 1000) + TTL) + '.' + randomBytes(16).toString('hex');
      return res.cookie(COOKIE, id + '.' + sig(id), {...cookieOpts, maxAge:TTL * 1000}).redirect(303, '/');
    });
    app.post('/__atlas/logout', (req, res) => {
      if (req.headers.origin !== origin) return res.sendStatus(403);
      return res.clearCookie(COOKIE, cookieOpts).redirect(303, '/');
    });
  }
  return { install, verifySocket: info => info.origin === origin && accepts(info.req) };
}
module.exports = { createGate };
