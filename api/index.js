// All server routes: /api/send-otp, /api/verify-otp, /api/enquiry, /api/track, /api/status-update
const crypto = require('crypto');
const { MongoClient } = require('mongodb');
const nodemailer = require('nodemailer');

const env = process.env;
let ready;
function database() {
  ready ||= (async () => {
    const db = (await new MongoClient(env.MONGODB_URI).connect()).db('refex');
    // MongoDB deletes these records by itself once expiresAt has passed
    for (const name of ['otps', 'sessions', 'hits'])
      await db.collection(name).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    return db;
  })().catch(e => { ready = undefined; throw e; });
  return ready;
}

const sendMail = (to, subject, text) => nodemailer.createTransport({
  service: 'gmail',
  auth: { user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD.replace(/\s/g, '') }
}).sendMail({ from: `REFEX <${env.GMAIL_USER}>`, to, subject, text });

const hash = v => crypto.createHash('sha256').update(v).digest('hex');
const later = minutes => new Date(Date.now() + minutes * 60000);
const clean = v => String(v ?? '').trim().toLowerCase();
const validEmail = e => e.length <= 254 && /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/.test(e);
const required = ['company', 'contact', 'mobile', 'email', 'city', 'state', 'industry', 'product', 'project'];
const FIRST_STEP = 'Manager Approval'; // the first approval step in your Kissflow workflow

// Limit: a few actions per 10 minutes per key
async function allowed(db, key, max = 5) {
  const hits = db.collection('hits');
  if (await hits.countDocuments({ key, expiresAt: { $gt: new Date() } }) >= max) return false;
  await hits.insertOne({ key, expiresAt: later(10) });
  return true;
}

module.exports = async (req, res) => {
  const reply = (code, text) => {
    res.statusCode = code;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(text);
  };
  try {
    const action = req.query.action;
    if (req.method !== 'POST') return reply(404, 'Not found');
    const body = typeof req.body === 'string' ? Object.fromEntries(new URLSearchParams(req.body)) : req.body || {};
    const field = name => String(body[name] ?? '').trim().slice(0, 1000);
    const db = await database();
    const otps = db.collection('otps'), sessions = db.collection('sessions'), enquiries = db.collection('enquiries');
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const email = clean(field('email'));

    if (action === 'send-otp') {
      if (!validEmail(email)) return reply(400, 'Enter a valid email address.');
      const old = await otps.findOne({ _id: email });
      if (old && Date.now() - old.sentAt < 60000) return reply(429, 'Please wait a minute before asking for another OTP.');
      if (!await allowed(db, 'ip:' + ip) || !await allowed(db, 'mail:' + email)) return reply(429, 'Too many OTP requests. Try again in 10 minutes.');
      if (!await allowed(db, 'all-otp', 50)) return reply(429, 'The service is busy. Please try again in a few minutes.');
      const code = String(crypto.randomInt(100000, 1000000));
      await otps.replaceOne({ _id: email }, { code: hash(code), tries: 0, sentAt: Date.now(), expiresAt: later(10) }, { upsert: true });
      await sendMail(email, 'Your REFEX verification code', `Your OTP is ${code}. It is valid for 10 minutes.`);
      return reply(200, 'OK');
    }

    if (action === 'verify-otp') {
      const entry = await otps.findOneAndUpdate(
        { _id: email, expiresAt: { $gt: new Date() } }, { $inc: { tries: 1 } }, { returnDocument: 'after' });
      if (!entry) return reply(400, 'OTP expired. Please request a new one.');
      if (entry.tries > 5) return reply(429, 'Too many wrong attempts. Please request a new OTP.');
      if (hash(field('otp')) !== entry.code) return reply(400, 'Wrong OTP. Please check and try again.');
      await otps.deleteOne({ _id: email });
      const token = crypto.randomBytes(32).toString('hex');
      await sessions.insertOne({ _id: hash(token), email, expiresAt: later(60) });
      return reply(200, token);
    }

    if (action === 'status-update') {
      if (!env.STATUS_KEY || req.headers['x-status-key'] !== env.STATUS_KEY) return reply(401, 'Wrong key');
      const status = field('status'); // shown to the customer exactly as Kissflow sends it
      if (!status) return reply(400, 'Status is missing');
      const done = ['completed', 'approved', 'rejected', 'withdrawn'].includes(clean(status));
      const step = done ? 'Workflow finished' : field('step');
      const change = { status, done, updated: new Date() };
      if (step) change.step = step;
      const filter = body.ref ? { ref: field('ref') }
        : { email, projectKey: clean(field('project')), done: { $ne: true }, status: { $nin: ['Approved', 'Rejected', 'Closed'] } };
      const item = await enquiries.findOneAndUpdate(filter, { $set: change }, { sort: { created: -1 } });
      // 200 even without a match: leads created by staff are not in this database
      return reply(200, item ? 'OK' : 'No matching enquiry');
    }

    if (action !== 'enquiry' && action !== 'track') return reply(404, 'Not found');
    const session = await sessions.findOne({ _id: hash(field('token')), expiresAt: { $gt: new Date() } });
    if (!session) return reply(401, 'Your session has ended. Please sign in again.');

    if (action === 'track') {
      const mine = await enquiries.find({ email: session.email }).sort({ created: -1 }).limit(100).toArray();
      return reply(200, JSON.stringify(mine.map(({ project, date, status, step, done }) => ({ project, date, status,
        step: step || (done || ['Approved', 'Rejected', 'Closed'].includes(status) ? 'Workflow finished' : FIRST_STEP) }))));
    }

    const lead = {};
    for (const f of [...required, 'description']) lead[f] = field(f);
    lead.email = session.email; // always the verified address
    if (required.some(f => !lead[f])) return reply(400, 'Please fill in all required fields.');
    if (!await allowed(db, 'enquiry:' + session.email)) return reply(429, 'Too many enquiries. Try again in 10 minutes.');
    lead.mobile = Number(lead.mobile);
    lead.leadSource = 'Face Book';
    lead.submittedBy = 'Guest';
    lead.submissionDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    lead.ref = 'ENQ-' + crypto.randomBytes(4).toString('hex').toUpperCase();

    const r = await fetch(env.WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(lead),
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) throw new Error(`Kissflow returned ${r.status}: ${await r.text()}`);
    await enquiries.insertOne({ ref: lead.ref, email: session.email, project: lead.project, projectKey: clean(lead.project),
      date: lead.submissionDate, status: 'Submitted', step: FIRST_STEP, created: new Date() });
    try {
      await sendMail(session.email, 'Your enquiry was submitted successfully',
        `Dear ${lead.contact},\n\nThank you. Your enquiry for "${lead.project}" has been submitted successfully. Our team will contact you soon.\n\nREFEX`);
      return reply(200, 'OK');
    } catch (e) {
      console.error('Confirmation email not sent:', e.message);
      return reply(200, 'NOMAIL');
    }
  } catch (e) {
    console.error(req.query.action, 'failed:', e.message);
    return reply(502, 'Something went wrong. Please try again.');
  }
};
