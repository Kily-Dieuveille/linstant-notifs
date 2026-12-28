import { DurableObject } from 'cloudflare:workers';

const PUSH = /^https:\/\/([\w-]+\.)*(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)\//;
const MAX = 500, LATE = 10 * 60e3;
const H = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST', 'access-control-max-age': '86400' };
const json = (o, status = 200) => Response.json(o, { status, headers: H });
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const bytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const utf = s => new TextEncoder().encode(s);

const page = u => `<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Notifications de L’instant</title>
<style>body{margin:0;min-height:100dvh;display:grid;place-content:center;justify-items:center;gap:16px;padding:24px;box-sizing:border-box;background:#a9dcf7;color:#14203f;font:17px/1.5 system-ui;text-align:center}h1{font-size:26px;margin:0}p{margin:0;max-width:34ch}code{background:#fff;border-radius:12px;padding:12px;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all}button{font:600 17px system-ui;background:#2c3a9e;color:#fff;border:0;border-radius:24px;padding:13px 26px}</style>
<h1>Ton serveur est prêt</h1><p>Copie son adresse, puis colle-la dans L’instant : Réglages, Rappels.</p><code id="a">${u}</code><button onclick="navigator.clipboard.writeText(document.getElementById('a').textContent).then(()=>this.textContent='Adresse copiée')">Copier l’adresse</button></html>`;

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: H });
    if (u.pathname === '/' && req.method === 'GET') return new Response(page(u.origin), { headers: { 'content-type': 'text/html;charset=utf-8' } });
    const k = /^Bearer ([\w-]{32,100})$/.exec(req.headers.get('authorization') || '')?.[1];
    if (!k) return json({ error: 'cle' }, 401);
    const c = env.CARNET.get(env.CARNET.idFromName(k));
    try {
      if (u.pathname === '/key' && req.method === 'GET') return json({ key: await c.key() });
      if (req.method !== 'POST') return json({ error: 'inconnu' }, 404);
      if (+(req.headers.get('content-length') || 0) > 1e6) return json({ error: 'taille' }, 413);
      if (u.pathname === '/off') return json(await c.off());
      const b = await req.json();
      if (typeof b?.endpoint !== 'string' || b.endpoint.length > 1000 || !(PUSH.test(b.endpoint) || (env.ESSAI && b.endpoint.startsWith(env.ESSAI)))) return json({ error: 'adresse' }, 400);
      const I = (Array.isArray(b.items) ? b.items : []).slice(0, MAX).filter(x => Number.isFinite(x?.t) && typeof x.b === 'string' && x.b.length < 5600 && /^[\w+/=-]+$/.test(x.b)).map(x => ({ t: x.t, b: x.b, l: Math.min(86400, Math.max(60, +x.l || 600)) }));
      if (u.pathname === '/sync') return json(await c.sync(b.endpoint, I));
      if (u.pathname === '/test' && I[0]) return json(await c.test(b.endpoint, I[0]));
      return json({ error: 'inconnu' }, 404);
    } catch (e) { console.error(e); return json({ error: 'serveur' }, 500); }
  }
};

export class Carnet extends DurableObject {
  async pair() {
    let k = await this.ctx.storage.get('vapid');
    if (!k) {
      const p = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      k = { pub: b64u(await crypto.subtle.exportKey('raw', p.publicKey)), jwk: await crypto.subtle.exportKey('jwk', p.privateKey) };
      const again = await this.ctx.storage.get('vapid');
      if (again) k = again; else await this.ctx.storage.put('vapid', k);
    }
    return k;
  }
  async key() { return (await this.pair()).pub; }
  async off() { await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); return { ok: true }; }

  /* la nouvelle liste remplace l'ancienne */
  async sync(endpoint, items) {
    const s = this.ctx.storage, old = await s.get('to'), gone = old === endpoint && !!(await s.get('gone'));
    if (gone) return { ok: false, gone: true };
    items = items.filter(x => x.t > Date.now() - 60e3).sort((a, b) => a.t - b.t);
    await s.put({ to: endpoint, items, gone: false });
    await this.next(items);
    return { ok: true, n: items.length, last: (await s.get('last')) || null };
  }
  async next(items) { if (items.length) await this.ctx.storage.setAlarm(Math.max(Date.now(), items[0].t)); else await this.ctx.storage.deleteAlarm(); }
  async test(endpoint, x) { const st = await this.send(endpoint, x); return { ok: st >= 200 && st < 300, status: st }; }

  async alarm() {
    const s = this.ctx.storage, now = Date.now(), all = (await s.get('items')) || [], due = all.filter(x => x.t <= now + 500), rest = all.filter(x => x.t > now + 500), to = await s.get('to');
    await s.put('items', rest); await this.next(rest);   /* retirées avant l'envoi : jamais deux fois */
    const again = [];
    for (const x of due) {
      if (!to || now - (x.o || x.t) > Math.max(LATE, x.l * 1e3)) continue;
      const st = await this.send(to, x);
      if (st === 404 || st === 410) { if ((await s.get('to')) === to) { await s.put({ gone: true, items: [] }); await s.deleteAlarm(); } return; }
      if (st >= 200 && st < 300) await s.put('last', { t: Date.now(), st });
      else if ((x.r || 0) < 3 && (st === 0 || st === 429 || st >= 500)) again.push({ ...x, o: x.o || x.t, r: (x.r || 0) + 1, t: Date.now() + 20e3 * 2 ** (x.r || 0) });
      else await s.put('last', { t: Date.now(), st });
    }
    if (again.length) { const L = [...((await s.get('items')) || []), ...again].sort((a, b) => a.t - b.t); await s.put('items', L); await this.next(L); }
  }

  async send(endpoint, x) {
    try {
      const { pub, jwk } = await this.pair(), aud = new URL(endpoint).origin;
      if (this.jw?.aud !== aud || this.jw.exp - Date.now() < 36e5) {
        const exp = Date.now() + 12 * 36e5, head = b64u(utf('{"typ":"JWT","alg":"ES256"}')) + '.' + b64u(utf(JSON.stringify({ aud, exp: Math.floor(exp / 1e3), sub: 'https://kily-dieuveille.github.io/instant/' })));
        const k = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
        this.jw = { aud, exp, tok: head + '.' + b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k, utf(head))) };
      }
      const r = await fetch(endpoint, { method: 'POST', body: bytes(x.b), headers: { authorization: `vapid t=${this.jw.tok}, k=${pub}`, 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: String(x.l), urgency: 'high' } });
      if (!r.ok) console.error('push', r.status, (await r.text()).slice(0, 200));
      else await r.body?.cancel();
      return r.status;
    } catch (e) { console.error(e); return 0; }
  }
}
