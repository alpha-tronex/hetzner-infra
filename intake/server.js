// alphatronex-intake: receives the contact form on alphatronex.com.
// Each submission is appended to /data/submissions.jsonl first, then sent to
// Telegram (@alphatronexbot) and by email. A failed notification never loses a
// submission: it is already on disk.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const nodemailer = require('nodemailer');

const PORT = Number(process.env.PORT || 8000);
const DATA_DIR = process.env.DATA_DIR || '/data';
const FILE = path.join(DATA_DIR, 'submissions.jsonl');
const MAX_BODY = 16 * 1024;
const PER_IP_PER_HOUR = 5;
const MIN_FILL_MS = 3000; // a person takes longer than this to fill the form

const NEEDS = ['Web app', 'Mobile app', 'AI or automation', 'Hosting or DevOps', 'Not sure yet'];
const TIMELINES = ['As soon as possible', 'In 1–3 months', 'Just exploring'];

const mailer = process.env.SMTP_HOST
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    })
  : null;

const hits = new Map(); // ip -> [timestamps]
function limited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > PER_IP_PER_HOUR;
}

const oneLine = (s) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').trim();
const text = (s) => String(s ?? '').replace(/\r\n?/g, '\n').trim();

function validate(b) {
  const f = {
    name: oneLine(b.name),
    email: oneLine(b.email),
    company: oneLine(b.company),
    need: oneLine(b.need),
    timeline: oneLine(b.timeline),
    message: text(b.message),
  };
  const errors = {};
  if (!f.name || f.name.length > 100) errors.name = 'Please enter your name.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(f.email) || f.email.length > 200)
    errors.email = 'Please enter a valid email address.';
  if (f.company.length > 150) errors.company = 'Please shorten the company name.';
  if (f.need && !NEEDS.includes(f.need)) errors.need = 'Please pick one of the options.';
  if (f.timeline && !TIMELINES.includes(f.timeline)) errors.timeline = 'Please pick one of the options.';
  if (f.message.length < 10) errors.message = 'Please tell us a little more (at least 10 characters).';
  if (f.message.length > 5000) errors.message = 'Please keep the message under 5,000 characters.';
  return { f, errors };
}

function summary(f, at) {
  return [
    `New request from alphatronex.com`,
    ``,
    `Name: ${f.name}`,
    `Email: ${f.email}`,
    f.company ? `Company: ${f.company}` : null,
    f.need ? `Needs: ${f.need}` : null,
    f.timeline ? `Timeline: ${f.timeline}` : null,
    `Received: ${at}`,
    ``,
    f.message,
  ].filter((l) => l !== null).join('\n');
}

async function telegram(msg) {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chat } = process.env;
  if (!token || !chat) return 'skipped';
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text: msg.slice(0, 4000), disable_web_page_preview: true }),
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error(`telegram ${r.status}`);
  return 'sent';
}

async function email(f, msg) {
  if (!mailer || !process.env.NOTIFY_EMAIL) return 'skipped';
  await mailer.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: process.env.NOTIFY_EMAIL,
    replyTo: { name: f.name, address: f.email },
    subject: `Website request: ${f.name}${f.need ? ` · ${f.need}` : ''}`.slice(0, 150),
    text: msg + `\n\nReply to this email to answer ${f.name} directly.`,
  });
  return 'sent';
}

function send(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && url === '/api/contact/health') return send(res, 200, { ok: true });
  if (url !== '/api/contact') return send(res, 404, { ok: false });
  if (req.method !== 'POST') return send(res, 405, { ok: false });
  if (!String(req.headers['content-type']).startsWith('application/json'))
    return send(res, 415, { ok: false, error: 'Expected JSON.' });

  let size = 0;
  const chunks = [];
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY) { send(res, 413, { ok: false, error: 'Message too large.' }); req.destroy(); }
    else chunks.push(c);
  });
  req.on('end', async () => {
    if (res.writableEnded) return;
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, { ok: false, error: 'Bad request.' }); }
    const ip = req.headers['x-real-ip'] || req.socket.remoteAddress;

    // Bots: honeypot filled, or submitted faster than a person could type.
    // Answer as if it worked so they don't adapt.
    const elapsed = Date.now() - Number(body.t || 0);
    if (body.website || !(elapsed >= MIN_FILL_MS)) {
      console.log(`dropped bot submission ip=${ip} honeypot=${!!body.website} elapsed=${elapsed}`);
      return send(res, 200, { ok: true });
    }
    if (limited(ip)) return send(res, 429, { ok: false, error: 'Too many messages. Please try again later or email us.' });

    const { f, errors } = validate(body);
    if (Object.keys(errors).length) return send(res, 422, { ok: false, errors });

    const at = new Date().toISOString();
    const record = { at, ...f, ip, ua: oneLine(req.headers['user-agent']).slice(0, 300) };
    let stored = false;
    try { fs.appendFileSync(FILE, JSON.stringify(record) + '\n', { mode: 0o600 }); stored = true; }
    catch (e) { console.error('store failed:', e.message); }

    const msg = summary(f, at);
    const [tg, em] = await Promise.allSettled([telegram(msg), email(f, msg)]);
    const sent = [tg, em].some((r) => r.status === 'fulfilled' && r.value === 'sent');
    console.log(`submission ${at} stored=${stored} telegram=${tg.status === 'fulfilled' ? tg.value : tg.reason.message} email=${em.status === 'fulfilled' ? em.value : em.reason.message}`);

    if (!stored && !sent) return send(res, 500, { ok: false, error: 'Something went wrong on our side. Please email us instead.' });
    send(res, 200, { ok: true });
  });
});

fs.mkdirSync(DATA_DIR, { recursive: true });
server.listen(PORT, () => console.log(`alphatronex-intake listening on ${PORT}; smtp=${!!mailer} telegram=${!!process.env.TELEGRAM_BOT_TOKEN}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
