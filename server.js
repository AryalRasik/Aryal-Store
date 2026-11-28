require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const multer = require('multer');
const nodemailer = require('nodemailer');
const axios = require('axios');
const { supabase, supabaseAdmin, from, initDb, isSupabaseTable } = require('./db');
const authRoutes = require('./server/routes/auth');
const payment = require('./server/payment');
const orderWorkflow = require('./server/orderWorkflow');
const deliveryLocations = require('./server/deliveryLocations');
const push = require('./server/push');
const variantService = require('./server/variants');

const UPLOADS_DIR = process.env.VERCEL
  ? '/tmp/uploads'
  : path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = /\.(jpg|jpeg|png|gif|webp|bmp|mp4|webm|ogg)$/i;
    if (allowed.test(path.extname(file.originalname))) return cb(null, true);
    cb(new Error('Only image/video files (jpg, jpeg, png, gif, webp, bmp, mp4, webm) are allowed'));
  }
});

const PRODUCT_IMAGE_BUCKET = 'product-images';
let productImageBucketReady = false;

async function ensureProductImageBucket() {
  if (!supabaseAdmin) return false;
  if (productImageBucketReady) return true;
  const { error } = await supabaseAdmin.storage.getBucket(PRODUCT_IMAGE_BUCKET);
  if (error) {
    const { error: createError } = await supabaseAdmin.storage.createBucket(PRODUCT_IMAGE_BUCKET, { public: true });
    if (createError && !/already exists/i.test(createError.message || '')) throw createError;
  }
  productImageBucketReady = true;
  return true;
}

async function saveUploadedFile(file) {
  if (supabaseAdmin) {
    try {
      await ensureProductImageBucket();
      const ext = (path.extname(file.originalname) || '').toLowerCase();
      const objectPath = 'products/' + Date.now() + '_' + crypto.randomBytes(8).toString('hex') + ext;
      const { error } = await supabaseAdmin.storage
        .from(PRODUCT_IMAGE_BUCKET)
        .upload(objectPath, file.buffer, {
          contentType: file.mimetype || 'application/octet-stream',
          upsert: false
        });
      if (error) throw error;
      const { data } = supabaseAdmin.storage.from(PRODUCT_IMAGE_BUCKET).getPublicUrl(objectPath);
      if (data && data.publicUrl) return data.publicUrl;
    } catch (err) {
      console.warn('Supabase Storage upload failed, using database fallback:', err.message);
    }
  }

  const { data, error } = await supabase
    .from('uploaded_files')
    .insert({
      file_name: file.originalname || '',
      mime_type: file.mimetype || 'application/octet-stream',
      file_data: file.buffer.toString('base64')
    })
    .select('id')
    .single();
  if (error) throw new Error('Could not store uploaded file: ' + error.message);
  return '/api/files/' + data.id;
}

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'aryal-store-jwt-secret-2026';

// Gzip JSON responses. The product catalogue is roughly 800 KB of JSON, which
// shrinks to ~100 KB gzipped — a big win when loading the store on slow links.
app.use(function (req, res, next) {
  if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next();
  const sendJson = res.json.bind(res);
  res.json = function (body) {
    let json;
    try { json = JSON.stringify(body); } catch (e) { return sendJson(body); }
    const buf = Buffer.from(json);
    if (buf.length < 1024) return sendJson(body);
    zlib.gzip(buf, function (err, zipped) {
      if (err) return sendJson(body);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', zipped.length);
      res.end(zipped);
    });
  };
  next();
});

app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
const ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'https://aryalstore.com.np',
  'https://www.aryalstore.com.np',
  'https://aryalstores.vercel.app',
  /\.netlify\.app$/,
  /\.vercel\.app$/
];
app.use(cors({
  origin: function(origin, callback) {
    if (!origin || process.env.NODE_ENV !== 'production') return callback(null, true);
    const allowed = ALLOWED_ORIGINS.some(o => {
      if (typeof o === 'string') return origin === o;
      if (o instanceof RegExp) return o.test(origin);
      return false;
    });
    if (allowed) return callback(null, true);
    callback(null, true);
  },
  credentials: true
}));
app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());


// Timeout middleware to prevent hanging requests
function requestTimeout(ms) {
  return function(req, res, next) {
    const timer = setTimeout(function() {
      if (!res.headersSent) {
        res.status(408).json({ error: 'Request timed out. Please try again.' });
      }
    }, ms);
    res.on('finish', function() { clearTimeout(timer); });
    next();
  };
}

// Mount auth routes with timeout (supports both /api/auth/* and /api/users/* for backward compatibility)
app.use('/api/auth', requestTimeout(25000), authRoutes);
app.use('/api/users', requestTimeout(25000), authRoutes);

// Rate limiter for login/register endpoints
const { rateLimiter } = require('./server/middleware/rateLimiter');

function authMiddleware(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const token = header.split(' ')[1];
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function adminMiddleware(req, res, next) {
  authMiddleware(req, res, function(err) {
    if (err) return next(err);
    if (req.user && req.user.role === 'admin') return next();
    return res.status(403).json({ error: 'Forbidden. Admin access required.' });
  });
}

function getSessionId(req) {
  return req.headers['x-session-id'] || 'anonymous_' + req.ip;
}

function isAdminRequest(req) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return false;
  try {
    const user = jwt.verify(header.split(' ')[1], JWT_SECRET);
    return !!(user && user.role === 'admin');
  } catch {
    return false;
  }
}

function stripProductCost(value) {
  if (Array.isArray(value)) return value.map(stripProductCost);
  if (value && typeof value === 'object') {
    const copy = Object.assign({}, value);
    for (const key of Object.keys(copy)) {
      if (key === 'cost_price') delete copy[key];
      else if (copy[key] && typeof copy[key] === 'object') copy[key] = stripProductCost(copy[key]);
    }
    return copy;
  }
  return value;
}

// Cost prices are admin-only. Public product responses never include them.
app.use(['/api/products', '/api/recommendations'], function(req, res, next) {
  if (req.method !== 'GET' || isAdminRequest(req)) return next();
  const sendJson = res.json.bind(res);
  res.json = function(body) {
    return sendJson(stripProductCost(body));
  };
  next();
});

const UNKNOWN_COLUMN_RE = /column\s+(?:\w+\.)?(\w+)\s+does not exist|could not find the '([^']+)' column of/i;

function unknownColumnOf(msg) {
  const m = msg && msg.match(UNKNOWN_COLUMN_RE);
  return m ? (m[1] || m[2]) : null;
}

async function supabaseInsert(table, payload) {
  const work = Object.assign({}, payload);
  for (let i = 0; i < 40; i++) {
    const { data, error } = await from(table).insert(work).select();
    if (!error) return { data, error };
    const col = unknownColumnOf(error.message);
    if (!col || !(col in work)) return { data, error };
    delete work[col];
  }
  return { data: null, error: new Error('Too many unknown columns while saving') };
}

async function supabaseUpdate(table, id, payload, idColumn) {
  const col = idColumn || 'id';
  const work = Object.assign({}, payload);
  for (let i = 0; i < 40; i++) {
    const { data, error } = await from(table).update(work).eq(col, id);
    if (!error) return { data, error };
    const col2 = unknownColumnOf(error.message);
    if (!col2 || !(col2 in work)) return { data, error };
    delete work[col2];
  }
  return { data: null, error: new Error('Too many unknown columns while saving') };
}

// ========== AUTH ==========
app.post('/api/login', async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.status(400).json({ error: 'Password is required' });
    const { data: setting } = await supabase.from('settings').select('*').eq('id', 1).maybeSingle();
    const adminPw = (setting && setting.admin_password) || 'admin123';
    if (password === adminPw) {
      const token = jwt.sign({ role: 'admin' }, JWT_SECRET, { expiresIn: '24h' });
      return res.json({ token });
    }
    res.status(401).json({ error: 'Invalid password' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== USER AUTH ==========

app.post('/api/users/register', async (req, res) => {
  try {
    const { name, email, password, phone, address } = req.body;
    if (!name || !email || !password) return res.status(400).json({ error: 'Name, email, and password are required' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Invalid email format' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    if (!/[0-9]/.test(password)) return res.status(400).json({ error: 'Password must contain at least one number' });
    const { data: existing } = await from('users').select('id').eq('email', email.toLowerCase()).maybeSingle();
    if (existing) return res.status(400).json({ error: 'An account with this email already exists' });
    const hashedPassword = await bcrypt.hash(password, 10);
    const id = Date.now().toString(36) + '_' + Math.random().toString(36).substr(2, 9);
    const { error: insertErr } = await from('users').insert({
      id, name, email: email.toLowerCase(), password: hashedPassword, phone: phone || '', address: address || '', facebook_id: '', created_at: new Date().toISOString()
    });
    if (insertErr) throw insertErr;
    const token = jwt.sign({ role: 'user', id, email: email.toLowerCase() }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user: { id, name, email: email.toLowerCase(), phone: phone || '', address: address || '' } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/login', async (req, res) => {
  try {
    const { email, phone, password } = req.body;
    const identifier = email || phone;
    if (!identifier || !password) return res.status(400).json({ error: 'Email/Phone and password are required' });
    let user;
    if (email) {
      const { data: u } = await from('users').select('*').eq('email', email.toLowerCase()).maybeSingle();
      user = u;
    } else {
      const { data: u } = await from('users').select('*').eq('phone', phone).maybeSingle();
      user = u;
    }
    if (!user) return res.status(401).json({ error: 'No account found with this ' + (email ? 'email' : 'phone number') });
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(401).json({ error: 'Incorrect password' });
    const token = jwt.sign({ role: 'user', id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user: { id: user.id, name: user.name, email: user.email, phone: user.phone || '', address: user.address || '' } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email is required' });
    const { data: user } = await from('users').select('id, name, email').eq('email', email.toLowerCase()).maybeSingle();
    if (!user) return res.status(404).json({ error: 'No account found with this email' });
    // In production, send a password reset email here.
    // For now, generate a temporary reset token and return success.
    const resetToken = jwt.sign({ id: user.id, email: user.email, purpose: 'reset' }, JWT_SECRET, { expiresIn: '15m' });
    res.json({ success: true, message: 'If the email exists, a reset link has been sent.', reset_token: resetToken });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/users/profile', authMiddleware, async (req, res) => {
  try {
    if (req.user.role === 'admin') {
      return res.json({ id: 'admin', name: 'Admin', email: 'admin@aryalstore.com' });
    }
    const { data: user } = await from('users').select('*').eq('id', req.user.id).maybeSingle();
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json({ id: user.id, name: user.name, email: user.email, phone: user.phone || '', address: user.address || '' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/facebook', async (req, res) => {
  try {
    const accessToken = req.body.accessToken || req.body.access_token;
    if (!accessToken) return res.status(400).json({ error: 'Facebook access token is required' });
    const fbRes = await axios.get('https://graph.facebook.com/v18.0/me', {
      params: { fields: 'id,name,email,picture.type(large)', access_token: accessToken }
    });
    const fbData = fbRes.data;
    if (!fbData || !fbData.id) return res.status(400).json({ error: 'Invalid Facebook token' });
    const fbEmail = (fbData.email || '').toLowerCase();
    const fbId = fbData.id;
    const fbName = fbData.name || 'Facebook User';
    const fbPicture = (fbData.picture && fbData.picture.data && fbData.picture.data.url) || '';
    const now = new Date().toISOString();
    const { data: existing } = await (await from('users')).select('*')
      .or('auth_provider_id.eq.' + fbId + ',email.eq.' + fbEmail)
      .maybeSingle();
    if (existing) {
      const updates = { last_login_at: now };
      if (existing.auth_provider !== 'facebook' || !existing.auth_provider_id) {
        updates.auth_provider = 'facebook';
        updates.auth_provider_id = fbId;
      }
      if (fbPicture && !existing.profile_picture) updates.profile_picture = fbPicture;
      if (!existing.email && fbEmail) updates.email = fbEmail;
      await (await from('users')).update(updates).eq('id', existing.id);
      const token = jwt.sign({ role: 'user', id: existing.id, email: existing.email || fbEmail }, JWT_SECRET, { expiresIn: '7d' });
      return res.json({ token, user: { id: existing.id, name: existing.name, email: existing.email || fbEmail, phone: existing.phone || '', address: existing.address || '', profile_picture: existing.profile_picture || fbPicture } });
    }
    const id = Date.now().toString(36) + '_' + Math.random().toString(36).substr(2, 9);
    const { error: insertErr } = await (await from('users')).insert({
      id, name: fbName, email: fbEmail, password: '',
      phone: '', address: '', auth_provider: 'facebook', auth_provider_id: fbId,
      profile_picture: fbPicture, created_at: now, last_login_at: now
    });
    if (insertErr) throw insertErr;
    const token = jwt.sign({ role: 'user', id, email: fbEmail || id + '@facebook.com' }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user: { id, name: fbName, email: fbEmail || '', phone: '', address: '', profile_picture: fbPicture } });
  } catch (err) {
    res.status(500).json({ error: 'Facebook authentication failed: ' + (err.response?.data?.error?.message || err.message) });
  }
});

// ========== UPLOAD ==========
app.post('/api/upload', adminMiddleware, (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    try {
      res.json({ url: await saveUploadedFile(req.file) });
    } catch (saveErr) {
      res.status(500).json({ error: saveErr.message });
    }
  });
});

app.post('/api/upload/multiple', adminMiddleware, (req, res) => {
  upload.array('files', 10)(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.files || !req.files.length) return res.status(400).json({ error: 'No files uploaded' });
    try {
      const urls = [];
      for (const file of req.files) urls.push(await saveUploadedFile(file));
      res.json({ urls });
    } catch (saveErr) {
      res.status(500).json({ error: saveErr.message });
    }
  });
});

const fileBufferCache = new Map();
const FILE_BUFFER_CACHE_MAX = 32;

function cachedFileBuffer(id, fileData) {
  const cached = fileBufferCache.get(id);
  if (cached) return cached;
  const buffer = Buffer.from(fileData, 'base64');
  if (fileBufferCache.size >= FILE_BUFFER_CACHE_MAX) {
    const oldest = fileBufferCache.keys().next().value;
    if (oldest !== undefined) fileBufferCache.delete(oldest);
  }
  fileBufferCache.set(id, buffer);
  return buffer;
}

app.get('/api/files/:id', async (req, res) => {
  const id = req.params.id || '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return res.status(404).json({ error: 'Not found' });
  }
  try {
    const { data, error } = await supabase
      .from('uploaded_files')
      .select('mime_type,file_data')
      .eq('id', id)
      .maybeSingle();
    if (error || !data || !data.file_data) return res.status(404).json({ error: 'Not found' });
    const etag = '"file-' + id + '"';
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    const buffer = cachedFileBuffer(id, data.file_data);
    res.setHeader('Content-Type', data.mime_type || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(buffer);
  } catch (fileErr) {
    console.error('File read error:', fileErr.message);
    res.status(500).json({ error: 'Could not load file' });
  }
});

// Google OAuth is handled by authRoutes (/api/auth/google and /api/users/google)

// ========== DIAGNOSTICS (safe: no secrets exposed) ==========
app.get('/api/diag', async (req, res) => {
  const out = { node: process.version, vercel: !!process.env.VERCEL };
  try {
    const url = (process.env.SUPABASE_URL || 'https://srlejludttajosnrfkca.supabase.co').replace(/\/$/, '');
    out.supabaseHost = new URL(url).host;
    const r = await fetch(url + '/auth/v1/health', { headers: { apikey: process.env.SUPABASE_KEY || '' } });
    out.directFetch = r.status;
  } catch (e) {
    out.directFetch = 'FAILED: ' + e.message;
    out.cause = e.cause ? (e.cause.code || e.cause.message || String(e.cause)) : null;
  }
  try {
    const { error } = await supabase.from('products').select('id', { count: 'exact', head: true });
    out.supabaseClient = error ? 'ERROR: ' + error.message : 'OK';
  } catch (e) {
    out.supabaseClient = 'THREW: ' + e.message;
    out.cause2 = e.cause ? (e.cause.code || e.cause.message || String(e.cause)) : null;
  }
  res.json(out);
});

// ========== OAUTH CONFIG ==========
app.get('/api/config/oauth', (req, res) => {
  res.json({
    google_client_id: process.env.GOOGLE_CLIENT_ID || '',
    facebook_app_id: process.env.FACEBOOK_APP_ID || '',
    environment: process.env.NODE_ENV || 'development'
  });
});

// ========== HERO ==========
app.get('/api/hero', async (req, res) => {
  try {
    const { data: hero } = await supabase.from('hero').select('heading, subtext').eq('id', 1).maybeSingle();
    res.json(hero || { heading: '', subtext: '' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/hero', adminMiddleware, async (req, res) => {
  try {
    const { heading, subtext } = req.body;
    const { error } = await supabase.from('hero').update({ heading: heading || '', subtext: subtext || '' }).eq('id', 1);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== ABOUT ==========
app.get('/api/about', async (req, res) => {
  try {
    const { data: about } = await supabase.from('about').select('title, heading, desc1, desc2, features').eq('id', 1).maybeSingle();
    res.json(about || { title: '', heading: '', desc1: '', desc2: '', features: '' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/about', adminMiddleware, async (req, res) => {
  try {
    const { title, heading, desc1, desc2, features } = req.body;
    const { error } = await supabase.from('about').update({
      title: title || '', heading: heading || '', desc1: desc1 || '', desc2: desc2 || '', features: features || ''
    }).eq('id', 1);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== PRODUCTS ==========
function parsePrice(priceStr) {
  if (!priceStr) return NaN;
  return parseFloat(String(priceStr).replace(/[^0-9.]/g, ''));
}

// The hosted products table has review_count but no rating column. Derive the
// rating from approved reviews so the storefront can still show star ratings.
async function attachProductRatings(products) {
  const list = Array.isArray(products) ? products : [];
  if (!list.length) return list;
  const ids = [...new Set(list.map(p => p && p.id).filter(Boolean))].map(String);
  const stats = new Map();
  const batches = [];
  for (let i = 0; i < ids.length; i += 80) {
    batches.push(ids.slice(i, i + 80));
  }
  const results = await Promise.all(batches.map(function(batch) {
    return supabase.from('reviews')
      .select('product_id,rating')
      .eq('status', 'approved')
      .in('product_id', batch);
  }));
  results.forEach(function(result) {
    (result.data || []).forEach(function(r) {
      const key = String(r.product_id);
      const entry = stats.get(key) || { sum: 0, count: 0 };
      entry.sum += Number(r.rating) || 0;
      entry.count += 1;
      stats.set(key, entry);
    });
  });
  list.forEach(function(p) {
    const entry = stats.get(String(p.id));
    const count = entry ? entry.count : 0;
    p.rating = count ? Math.round((entry.sum / count) * 10) / 10 : 0;
    p.review_count = count;
  });
  return list;
}

const showcaseCache = new Map();
const productListCache = new Map();
const flashSalesCache = new Map();
const SHOWCASE_CACHE_TTL_MS = 60 * 1000;
const PRODUCT_LIST_CACHE_TTL_MS = 30 * 1000;
const FLASH_SALES_CACHE_TTL_MS = 30 * 1000;

async function cachedValue(cache, key, ttlMs, loader, isValid) {
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  const value = await loader();
  if (!isValid || isValid(value)) cache.set(key, { value: value, expires: Date.now() + ttlMs });
  return value;
}

function cachedShowcase(key, loader) {
  return cachedValue(showcaseCache, key, SHOWCASE_CACHE_TTL_MS, loader, Array.isArray);
}

function cachedProductList(key, loader) {
  return cachedValue(productListCache, key, PRODUCT_LIST_CACHE_TTL_MS, loader, function(value) {
    return !!value && Array.isArray(value.data);
  });
}

function invalidateProductCaches() {
  showcaseCache.clear();
  productListCache.clear();
  flashSalesCache.clear();
}

async function syncProductReviewStats(productId) {
  if (!productId) return;
  const { data: rows } = await supabase.from('reviews')
    .select('rating')
    .eq('product_id', productId)
    .eq('status', 'approved');
  const count = rows ? rows.length : 0;
  await supabase.from('products').update({ review_count: count }).eq('id', productId);
}

  const PRODUCT_LIST_SELECT = 'id,name,description,price,cost_price,compare_price,image_url,image,images,category,subcategory,sizes,colors,material,brand,sku,icon,gradient,video_url,care_instructions,fit_info,stock,stock_count,sold_count,review_count,is_featured,is_new,is_best_seller,is_trending,status,created_at';

  async function getDefaultProductsPage(pageNum, limitNum, sortKey, filterStatus) {
    const start = (pageNum - 1) * limitNum;
    const load = async function() {
      let query = supabase.from('products')
        .select(PRODUCT_LIST_SELECT, { count: 'exact' });
      if (filterStatus) query = query.eq('status', 'active');
      let result = await query
        .order('created_at', { ascending: false, nullsFirst: false })
        .range(start, start + limitNum - 1);
      if (filterStatus && result.error && result.error.message && result.error.message.includes('does not exist')) {
        result = await supabase.from('products')
          .select(PRODUCT_LIST_SELECT, { count: 'exact' })
          .order('created_at', { ascending: false, nullsFirst: false })
          .range(start, start + limitNum - 1);
      }
      if (result.error) throw result.error;
      await attachProductRatings(result.data || []);
      return result;
    };
    if (!filterStatus) return load();
    return cachedProductList('list:' + pageNum + ':' + limitNum + ':' + sortKey, load);
  }

  app.get('/api/products', async (req, res) => {
    try {
      const { category, sort, search, min_price, max_price, brand, color, size, material, page, limit } = req.query;
      const hasPage = page !== undefined && page !== null && String(page).trim() !== '';
      const hasLimit = limit !== undefined && limit !== null && String(limit).trim() !== '';
      const parsedLimit = parseInt(limit, 10);
      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.min(48, Math.max(1, hasLimit && !isNaN(parsedLimit) ? parsedLimit : 48));
      const wantsPagination = hasPage || hasLimit;
      const adminRequest = isAdminRequest(req);
      const cacheControl = adminRequest ? 'private, no-store' : 'public, max-age=30, stale-while-revalidate=120';

      function applyCommonFilters(q, includeStatus) {
        if (includeStatus && !adminRequest) q = q.eq('status', 'active');
        if (category && category !== 'all') {
          const cats = String(category).split(',').map(c => c.trim()).filter(Boolean);
          q = cats.length > 1 ? q.in('category', cats) : q.eq('category', category);
        }
        if (brand) q = q.eq('brand', brand);
        if (material) q = q.ilike('material', '%' + material + '%');
        if (search) q = q.or('name.ilike.%' + search + '%,description.ilike.%' + search + '%');
        return q;
      }

      function applyFastOptions(q, options) {
        if (options.order) {
          q = q.order(options.order.column, { ascending: false, nullsFirst: false });
        }
        if (options.range) q = q.range(options.range.from, options.range.to);
        return q;
      }

      async function fetchProducts(filterStatus, options) {
        const selectArgs = options.count ? { count: 'exact' } : undefined;
        let q = selectArgs
          ? supabase.from('products').select(PRODUCT_LIST_SELECT, selectArgs)
          : supabase.from('products').select(PRODUCT_LIST_SELECT);
        q = applyCommonFilters(q, filterStatus);
        return await applyFastOptions(q, options);
      }

      async function fetchSearchFallback(options) {
        let q = supabase.from('products').select(PRODUCT_LIST_SELECT);
        if (!adminRequest) q = q.eq('status', 'active');
        if (category && category !== 'all') {
          const cats = String(category).split(',').map(c => c.trim()).filter(Boolean);
          q = cats.length > 1 ? q.in('category', cats) : q.eq('category', category);
        }
        if (brand) q = q.eq('brand', brand);
        if (material) q = q.ilike('material', '%' + material + '%');
        if (search) q = q.or('name.ilike.%' + search + '%');
        return await applyFastOptions(q, options);
      }

      async function fetchWithFallback(options) {
        const result = await fetchProducts(!adminRequest, options);
        if (!adminRequest && result.error && result.error.message && result.error.message.includes('does not exist')) {
          const fallback = await fetchProducts(false, options);
          if (fallback.error) throw fallback.error;
          return fallback;
        }
        if (result.error && result.error.message && result.error.message.includes('Could not find') && search) {
          const fallback = await fetchSearchFallback(options);
          if (fallback.error) throw fallback.error;
          return fallback;
        }
        if (result.error) throw result.error;
        return result;
      }

      const needsClientProcessing = !!(color || size || min_price || max_price ||
        sort === 'price_asc' || sort === 'price_desc' || sort === 'rating' || sort === 'popular');

      if (!needsClientProcessing) {
        const start = (pageNum - 1) * limitNum;
        const range = wantsPagination ? { from: start, to: start + limitNum - 1 } : null;
        const options = {
          count: wantsPagination,
          order: { column: sort === 'popular' ? 'sold_count' : 'created_at', ascending: false },
          range: range
        };
        const buildFastResult = async function() {
          const result = await fetchWithFallback(options);
          await attachProductRatings(result.data || []);
          return result;
        };
        const cacheableList = wantsPagination && !category && !brand && !material && !search &&
          !color && !size && !min_price && !max_price && (!sort || sort === 'newest');
        const result = cacheableList
          ? await getDefaultProductsPage(pageNum, limitNum, sort || '', !adminRequest)
          : await buildFastResult();
        const products = result.data || [];

        if (wantsPagination) {
          const total = typeof result.count === 'number' ? result.count : products.length;
          res.set('Cache-Control', cacheControl);
          return res.json({
            items: products,
            total: total,
            page: pageNum,
            limit: limitNum,
            hasMore: start + products.length < total
          });
        }

        if (!category && !brand && !material && !search && !color && !size && !min_price && !max_price && !sort) {
          res.set('Cache-Control', cacheControl);
        }
        return res.json(products);
      }

      let products = (await fetchWithFallback({})).data || [];
      await attachProductRatings(products);

      if (color) products = products.filter(p => p.colors && p.colors.toLowerCase().includes(color.toLowerCase()));
      if (size) products = products.filter(p => p.sizes && p.sizes.split(',').map(s => s.trim().toLowerCase()).includes(size.toLowerCase()));
      if (min_price) products = products.filter(p => { const v = parsePrice(p.price); return !isNaN(v) && v >= parseFloat(min_price); });
      if (max_price) products = products.filter(p => { const v = parsePrice(p.price); return !isNaN(v) && v <= parseFloat(max_price); });

      const byCreated = (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''));
      if (sort === 'price_asc') products.sort((a, b) => parsePrice(a.price) - parsePrice(b.price));
      else if (sort === 'price_desc') products.sort((a, b) => parsePrice(b.price) - parsePrice(a.price));
      else if (sort === 'newest') products.sort(byCreated);
      else if (sort === 'popular') products.sort((a, b) => (b.sold_count || 0) - (a.sold_count || 0));
      else if (sort === 'rating') products.sort((a, b) => (b.rating || 0) - (a.rating || 0));
      else products.sort(byCreated);

      const total = products.length;
      if (wantsPagination) {
        const start = (pageNum - 1) * limitNum;
        const paged = products.slice(start, start + limitNum);
        res.set('Cache-Control', cacheControl);
        return res.json({ items: paged, total, page: pageNum, limit: limitNum, hasMore: start + paged.length < total });
      }

      if (!category && !brand && !material && !search && !color && !size && !min_price && !max_price && !sort) {
        res.set('Cache-Control', cacheControl);
      }
      res.json(products);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });


  app.get('/api/products/search', async (req, res) => {
    try {
      const qs = (req.query.q || '').trim();
      if (!qs) return res.json([]);
      let products;
      try {
        const result = await supabase
          .from('products')
          .select('id, name, price, image_url, category')
          .eq('status', 'active')
          .or('name.ilike.%' + qs + '%,description.ilike.%' + qs + '%,category.ilike.%' + qs + '%')
          .order('sold_count', { ascending: false })
          .limit(10);
        if (result.error) throw result.error;
        products = result.data;
      } catch {
        try {
          const result = await supabase
            .from('products')
            .select('id, name, price, image_url, category')
            .eq('status', 'active')
            .or('name.ilike.%' + qs + '%,category.ilike.%' + qs + '%')
            .order('sold_count', { ascending: false })
            .limit(10);
          if (result.error) throw result.error;
          products = result.data;
        } catch {
          products = [];
        }
      }
      res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
      res.json(products || []);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  const SHOWCASE_LOADERS = {
    featured: async function() {
      const { data: rows, error } = await supabase.from('products').select(PRODUCT_LIST_SELECT).eq('status', 'active').eq('is_featured', 1).order('created_at', { ascending: false }).limit(12);
      if (error) throw error;
      return await attachProductRatings(rows || []);
    },
    'best-sellers': async function() {
      const { data: rows, error } = await supabase.from('products').select(PRODUCT_LIST_SELECT).eq('status', 'active').order('sold_count', { ascending: false }).limit(8);
      if (error) throw error;
      return await attachProductRatings(rows || []);
    },
    'new-arrivals': async function() {
      const { data: rows, error } = await supabase.from('products').select(PRODUCT_LIST_SELECT).eq('status', 'active').order('created_at', { ascending: false }).limit(8);
      if (error) throw error;
      return await attachProductRatings(rows || []);
    },
    trending: async function() {
      const { data: rows, error } = await supabase.from('products').select('*').eq('is_trending', 1).order('sold_count', { ascending: false }).limit(8);
      if (error) throw error;
      return await attachProductRatings(rows || []);
    }
  };

  function getShowcaseData(key) {
    return cachedShowcase(key, SHOWCASE_LOADERS[key]);
  }

  app.get('/api/products/featured', async (req, res) => {
    try {
      const products = await getShowcaseData('featured');
      res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
      res.json(products);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/products/best-sellers', async (req, res) => {
    try {
      const products = await getShowcaseData('best-sellers');
      res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
      res.json(products);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/products/new-arrivals', async (req, res) => {
    try {
      const products = await getShowcaseData('new-arrivals');
      res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
      res.json(products);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

app.get('/api/products/trending', async (req, res) => {
  try {
    const products = await getShowcaseData('trending');
    res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    res.json(products);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


function parseImageList(value) {
  const urls = [];
  const seen = new Set();
  const add = (item) => {
    const url = typeof item === 'string' ? item.trim() : (item && (item.image_url || item.url) || '').trim();
    if (!url || seen.has(url)) return;
    seen.add(url);
    urls.push(url);
  };
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) parsed.forEach(add);
      else add(value);
    } catch {
      value.split(',').forEach(add);
    }
  } else if (Array.isArray(value)) {
    value.forEach(add);
  } else if (value && typeof value === 'object') {
    add(value);
  }
  return urls;
}

app.get('/api/products/:id', async (req, res) => {
  try {
    const { data: product, error } = await supabase.from('products').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!product) return res.status(404).json({ error: 'Product not found' });
    const { data: images } = await supabase.from('product_images').select('*').eq('product_id', product.id).order('sort_order').order('is_primary', { ascending: false });
    const imageUrls = [];
    const seen = new Set();
    const addImage = (url) => {
      url = (url || '').trim();
      if (!url || seen.has(url)) return;
      seen.add(url);
      imageUrls.push(url);
    };
    addImage(product.image_url || product.image);
    parseImageList(product.images).forEach(addImage);
    (images || []).forEach(img => addImage(img.image_url));
    product.images_list = imageUrls.map((url, index) => ({ image_url: url, is_primary: index === 0 ? 1 : 0 }));
    const { data: reviews } = await supabase.from('reviews').select('*').eq('product_id', product.id).eq('status', 'approved').order('created_at', { ascending: false }).limit(10);
    product.reviews = reviews || [];
    const rated = product.reviews.filter(function(r) { return Number(r.rating) > 0; });
    product.rating = rated.length ? Math.round((rated.reduce(function(s, r) { return s + Number(r.rating); }, 0) / rated.length) * 10) / 10 : 0;
    product.review_count = rated.length;
    try {
      product.variants = await variantService.fetchProductVariants(product.id, { includeInactive: isAdminRequest(req) });
      product.variant_managed = product.variants.length > 0;
    } catch (variantErr) {
      console.warn('Could not load product variants:', variantErr.message);
      product.variants = [];
      product.variant_managed = false;
    }
    res.json(product);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/products', adminMiddleware, async (req, res) => {
  try {
    const { name, category, subcategory, description, desc, price, cost_price, compare_price, icon, gradient, image_url, image, images, video_url, sizes_legacy, colors_legacy, material, care_instructions, fit_info, brand, sku, stock, stock_count, is_featured, is_new, is_best_seller, is_trending, status, manage_variants } = req.body;
    const sizes = req.body.sizes !== undefined ? req.body.sizes : sizes_legacy;
    const colors = req.body.colors !== undefined ? req.body.colors : colors_legacy;
    const variantRows = variantService.normalizeVariants(req.body.variants);
    if (!name || !category) return res.status(400).json({ error: 'Name and category are required' });
    const imageList = parseImageList(images);
    const primaryImage = image_url || image || imageList[0] || '';
    const { data, error } = await supabaseInsert('products', {
      name, category, subcategory: subcategory || '',
      description: description || desc || '',
      price: price !== undefined && price !== null && price !== '' ? price : 0,
      cost_price: cost_price !== undefined && cost_price !== null && cost_price !== '' ? cost_price : 0,
      compare_price: compare_price !== undefined && compare_price !== null && compare_price !== '' ? compare_price : 0,
      icon: icon || 'fas fa-box',
      gradient: gradient || 'linear-gradient(135deg, #e94560, #d63851)',
      image_url: primaryImage, images: imageList, video_url: video_url || '',
      sizes: sizes || '', colors: colors || '', material: material || '',
      care_instructions: care_instructions || '', fit_info: fit_info || '',
      brand: brand || '', sku: sku || '', stock: stock ?? stock_count ?? 100,
      status: status || 'active',
      is_featured: is_featured ? 1 : 0, is_new: is_new ? 1 : 0,
      is_best_seller: is_best_seller ? 1 : 0, is_trending: is_trending ? 1 : 0
    });
    if (error) throw error;
    const product = data && data[0] ? data[0] : null;

    if (product && variantRows.length && manage_variants !== false) {
      try {
        await variantService.syncProductVariants(product, variantRows, {
          colors: colors || variantRows.map(v => v.color).join(','),
          sizes: sizes || variantRows.map(v => v.size).join(',')
        });
        const refreshed = await supabase.from('products').select('*').eq('id', product.id).maybeSingle();
        if (refreshed.data) Object.assign(product, refreshed.data);
        product.variants = await variantService.fetchProductVariants(product.id, { includeInactive: true });
      } catch (variantErr) {
        await supabase.from('products').delete().eq('id', product.id);
        if (variantService.isMissingVariantsTable(variantErr)) {
          return res.status(500).json({ error: 'Product variants are not set up yet. Run supabase-migration-product-variants.sql in Supabase, then try again.' });
        }
        throw variantErr;
      }
    }

    invalidateProductCaches();
    res.json(product || { success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/products/:id', adminMiddleware, async (req, res) => {
  try {
    const { name, category, subcategory, description, desc, price, cost_price, compare_price, icon, gradient, image_url, image, images, video_url, sizes_legacy, colors_legacy, material, care_instructions, fit_info, brand, sku, stock, stock_count, is_featured, is_new, is_best_seller, is_trending, status, manage_variants } = req.body;
    const sizes = req.body.sizes !== undefined ? req.body.sizes : sizes_legacy;
    const colors = req.body.colors !== undefined ? req.body.colors : colors_legacy;
    const variantRows = variantService.normalizeVariants(req.body.variants);
    const manageVariants = variantRows.length > 0 && manage_variants !== false;

    const { data: currentProduct, error: currentError } = await supabase.from('products').select('*').eq('id', req.params.id).maybeSingle();
    if (currentError) throw currentError;
    if (!currentProduct) return res.status(404).json({ error: 'Product not found' });

    const updateData = {
      name, category, subcategory, price, cost_price, compare_price, icon, gradient,
      video_url, sizes, colors, material, care_instructions,
      fit_info, brand, sku, status,
      is_featured: is_featured ? 1 : 0, is_new: is_new ? 1 : 0,
      is_best_seller: is_best_seller ? 1 : 0, is_trending: is_trending ? 1 : 0,
      description: description || desc,
      image_url: image_url || image,
      stock: stock ?? stock_count
    };
    if (manageVariants) delete updateData.stock;
    if (images !== undefined) updateData.images = parseImageList(images);
    const { error } = await supabaseUpdate('products', req.params.id, updateData);
    if (error) throw error;

    let savedVariants = [];
    if (manageVariants) {
      try {
        savedVariants = await variantService.syncProductVariants(currentProduct, variantRows, {
          colors: colors || variantRows.map(v => v.color).join(','),
          sizes: sizes || variantRows.map(v => v.size).join(',')
        });
      } catch (variantErr) {
        if (variantService.isMissingVariantsTable(variantErr)) {
          return res.status(500).json({ error: 'Product variants are not set up yet. Run supabase-migration-product-variants.sql in Supabase, then try again.' });
        }
        throw variantErr;
      }
    }

    invalidateProductCaches();
    res.json({ success: true, variants: savedVariants });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/products/:id', adminMiddleware, async (req, res) => {
  try {
    const id = req.params.id;
    // Look up the image and clear dependent rows at the same time. Running
    // these in parallel removes four extra sequential round-trips, which is
    // what made deletes feel slow.
    const [productResult] = await Promise.all([
      supabase.from('products').select('image_url,image').eq('id', id).maybeSingle(),
      Promise.allSettled([
        supabase.from('product_images').delete().eq('product_id', id),
        supabase.from('wishlist').delete().eq('product_id', id),
        supabase.from('recently_viewed').delete().eq('product_id', id),
        supabase.from('reviews').delete().eq('product_id', id),
        supabase.from('flash_sale_products').delete().eq('product_id', id),
        supabase.from('product_variants').delete().eq('product_id', String(id))
      ])
    ]);
    const { error } = await supabase.from('products').delete().eq('id', id);
    if (error) throw error;
    invalidateProductCaches();
    res.json({ success: true });

    // Only local /uploads files need cleaning up; hosted URLs are untouched.
    const img = (productResult && productResult.data && (productResult.data.image_url || productResult.data.image)) || '';
    if (img.indexOf('/uploads/') === 0) {
      fs.promises.unlink(path.join(__dirname, img)).catch(function() {});
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== CATEGORIES ==========
app.get('/api/categories', async (req, res) => {
  try {
    const { data: cats, error } = await supabase.from('categories').select('*').order('sort_order').order('name');
    if (error) throw error;
    res.json(cats || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/categories', adminMiddleware, async (req, res) => {
  try {
    const { name, slug, parent_id, description, image } = req.body;
    if (!name || !slug) return res.status(400).json({ error: 'Name and slug are required' });
    const { data, error } = await supabase.from('categories').insert({
      name, slug, parent_id: parent_id || 0, description: description || '', image: image || ''
    }).select();
    if (error) throw error;
    res.json(data && data[0] ? data[0] : { success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/categories/:id', adminMiddleware, async (req, res) => {
  try {
    const { error } = await supabase.from('categories').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== PRODUCT IMAGES ==========
app.post('/api/product-images', adminMiddleware, async (req, res) => {
  try {
    const { product_id, image_url, is_primary } = req.body;
    if (!product_id || !image_url) return res.status(400).json({ error: 'Product ID and image URL required' });
    const { error } = await supabase.from('product_images').insert({
      product_id, image_url, is_primary: is_primary || false, sort_order: 0
    });
    if (error) throw error;
    invalidateProductCaches();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/product-images/:id', adminMiddleware, async (req, res) => {
  try {
    const { error } = await supabase.from('product_images').delete().eq('id', req.params.id);
    if (error) throw error;
    invalidateProductCaches();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== TESTIMONIALS ==========
app.get('/api/testimonials', async (req, res) => {
  try {
    const { data: testimonials, error } = await supabase.from('testimonials').select('*').order('id');
    if (error) throw error;
    res.json(testimonials || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/testimonials', adminMiddleware, async (req, res) => {
  try {
    const { name, label, text, stars } = req.body;
    if (!name || !text) return res.status(400).json({ error: 'Name and text are required' });
    const { data, error } = await supabase.from('testimonials').insert({
      name, label: label || 'Customer', text, stars: stars || 5
    }).select();
    if (error) throw error;
    res.json(data && data[0] ? data[0] : { success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/testimonials/:id', adminMiddleware, async (req, res) => {
  try {
    const { error } = await supabase.from('testimonials').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== CONTACT ==========
app.get('/api/contact', async (req, res) => {
  try {
    const { data: contact } = await supabase.from('contact').select('*').eq('id', 1).maybeSingle();
    res.json(contact || { address: '', phone: '', email: '', hours: '', lat: '28.0340872', lng: '83.4126681', whatsapp: '' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/contact', adminMiddleware, async (req, res) => {
  try {
    const { address, phone, email, hours, lat, lng, whatsapp } = req.body;
    const { error } = await supabase.from('contact').update({
      address: address || '', phone: phone || '', email: email || '', hours: hours || '',
      lat: lat || '28.0340872', lng: lng || '83.4126681', whatsapp: whatsapp || ''
    }).eq('id', 1);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== REVERSE GEOCODING ==========
const geocodeCache = new Map();
const GEOCODE_CACHE_TTL = 24 * 60 * 60 * 1000;
let geocodeLastRequest = 0;

app.get('/api/geocode/reverse', async (req, res) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return res.status(400).json({ error: 'Valid lat and lng are required' });
    }

    const key = `${lat.toFixed(5)},${lng.toFixed(5)}`;
    const cached = geocodeCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return res.json(cached.data);

    const wait = Math.max(0, 1100 - (Date.now() - geocodeLastRequest));
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    geocodeLastRequest = Date.now();

    const { data } = await axios.get('https://nominatim.openstreetmap.org/reverse', {
      params: { lat, lon: lng, format: 'jsonv2', zoom: 18, addressdetails: 1, 'accept-language': 'en' },
      headers: {
        'User-Agent': 'AryalStore/1.0',
        'Accept': 'application/json'
      },
      timeout: 8000
    });

    if (!data || data.error) {
      return res.status(404).json({ error: 'No address found for this location' });
    }

    const a = data.address || {};
    const payload = {
      success: true,
      display_name: data.display_name || '',
      latitude: lat,
      longitude: lng,
      address: {
        house_number: a.house_number || '',
        road: a.road || a.pedestrian || a.footway || '',
        neighbourhood: a.neighbourhood || a.suburb || a.hamlet || '',
        city: a.city || a.town || a.village || a.municipality || '',
        municipality: a.municipality || a.city || a.town || a.village || '',
        county: a.county || '',
        district: a.state_district || a.county || '',
        state: a.state || a.province || '',
        postcode: a.postcode || '',
        country: a.country || ''
      }
    };

    geocodeCache.set(key, { data: payload, expiresAt: Date.now() + GEOCODE_CACHE_TTL });
    if (geocodeCache.size > 300) {
      const oldest = geocodeCache.keys().next().value;
      geocodeCache.delete(oldest);
    }
    res.json(payload);
  } catch (err) {
    const status = err.response && err.response.status === 429 ? 429 : 502;
    res.status(status).json({ error: 'Could not look up this location. You can still enter your address manually.' });
  }
});

// ========== MESSAGES ==========
app.post('/api/messages', async (req, res) => {
  try {
    const { name, email, subject, message } = req.body;
    if (!name || !email || !message) return res.status(400).json({ error: 'Name, email, and message are required' });
    const { error } = await supabase.from('messages').insert({ name, email, subject: subject || '', message });
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/messages', adminMiddleware, async (req, res) => {
  try {
    const { is_read } = req.query;
    let query = supabase.from('messages').select('*').order('id', { ascending: false });
    if (is_read !== undefined) query = query.eq('is_read', parseInt(is_read));
    const { data: messages, error } = await query;
    if (error) throw error;
    res.json(messages || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/messages/:id/read', adminMiddleware, async (req, res) => {
  try {
    const { error } = await supabase.from('messages').update({ is_read: 1 }).eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/messages/:id', adminMiddleware, async (req, res) => {
  try {
    const { error } = await supabase.from('messages').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== NOTIFICATIONS ==========
function sendOrderEmail(order, items, settings) {
  if (!settings.notify_email || !settings.store_email || !settings.smtp_host) return;
  try {
    const transporter = nodemailer.createTransport({
      host: settings.smtp_host,
      port: settings.smtp_port || 587,
      secure: (settings.smtp_port || 587) === 465,
      auth: { user: settings.smtp_user, pass: settings.smtp_pass }
    });
    const itemsHtml = items.map(i =>
      '<tr><td style="padding:6px;border-bottom:1px solid #eee;">' + i.product_name + '</td><td style="padding:6px;border-bottom:1px solid #eee;text-align:center;">' + i.quantity + '</td><td style="padding:6px;border-bottom:1px solid #eee;text-align:right;">' + i.unit_price + '</td><td style="padding:6px;border-bottom:1px solid #eee;text-align:right;">Rs. ' + (parseInt(String(i.unit_price || '0').replace(/[^0-9]/g,'')) * i.quantity).toLocaleString() + '</td></tr>'
    ).join('');
    const mailOptions = {
      from: settings.smtp_user,
      to: settings.store_email,
      subject: 'New Order #' + order.id + ' - ' + order.customer_name,
      html: '<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;"><h2 style="background:#e94560;color:#fff;padding:16px;border-radius:8px 8px 0 0;margin:0;">New Order Received</h2><div style="border:1px solid #ddd;border-top:0;padding:20px;border-radius:0 0 8px 8px;"><p><strong>Order #:</strong> ' + order.id + '</p><p><strong>Date:</strong> ' + new Date(order.created_at).toLocaleString() + '</p><p><strong>Customer:</strong> ' + order.customer_name + '</p><p><strong>Phone:</strong> ' + order.customer_phone + '</p><p><strong>Email:</strong> ' + (order.customer_email || 'N/A') + '</p><p><strong>Address:</strong> ' + order.customer_address + '</p><p><strong>Payment:</strong> Online Payment (' + (order.payment_status || 'pending') + ')</p><p><strong>Notes:</strong> ' + (order.notes || 'N/A') + '</p><table style="width:100%;border-collapse:collapse;margin-top:12px;"><thead><tr style="background:#f5f5f5;"><th style="padding:8px;text-align:left;">Item</th><th style="padding:8px;text-align:center;">Qty</th><th style="padding:8px;text-align:right;">Price</th><th style="padding:8px;text-align:right;">Total</th></tr></thead><tbody>' + itemsHtml + '</tbody></table><hr style="border:none;border-top:2px solid #eee;margin:12px 0;"><p style="font-size:1.1rem;text-align:right;"><strong>Total: Rs. ' + (parseInt(String(order.total_amount || '0').replace(/[^0-9]/g,'')) || 0).toLocaleString() + '</strong></p><p style="font-size:1.1rem;text-align:right;"><strong>Status: Pending</strong></p><hr style="border:none;border-top:2px solid #eee;margin:12px 0;"><p style="font-size:0.85rem;color:#888;text-align:center;">This is an automated notification from ' + (settings.store_name || 'Aryal Store') + '.</p></div></div>'
    };
    transporter.sendMail(mailOptions).catch(function() {});
  } catch(e) {}
}

function sendOrderWhatsApp(order, items, settings) {
  if (!settings.notify_whatsapp || !settings.whatsapp_number) return;
  try {
    const itemsStr = items.map(function(i) { return '  ' + i.product_name + ' x' + (i.quantity || i.qty) + ' = Rs. ' + (parseInt(String(i.unit_price || i.price || '0').replace(/[^0-9]/g,'')) * (i.quantity || i.qty || 1)).toLocaleString(); }).join('\n');
    const total = (parseInt(String(order.total_amount || '0').replace(/[^0-9]/g,'')) || 0).toLocaleString();
    const message = 'New Order #' + order.id + '\n\nCustomer: ' + order.customer_name + '\nPhone: ' + order.customer_phone + '\nEmail: ' + (order.customer_email || 'N/A') + '\nAddress: ' + order.customer_address + '\nPayment: Online Payment (' + (order.payment_status || 'pending') + ')\nNotes: ' + (order.notes || 'N/A') + '\n\nItems:\n' + itemsStr + '\n\nTotal: Rs. ' + total + '\nStatus: Pending';
    const waUrl = 'https://wa.me/' + settings.whatsapp_number.replace(/[^0-9]/g,'') + '?text=' + encodeURIComponent(message);
    console.log('WhatsApp notification URL:', waUrl);

    if (settings.whatsapp_api_token && settings.whatsapp_phone_id) {
      axios.post('https://graph.facebook.com/v18.0/' + settings.whatsapp_phone_id + '/messages', {
        messaging_product: 'whatsapp',
        to: settings.whatsapp_number.replace(/[^0-9]/g,''),
        type: 'text',
        text: { body: message }
      }, {
        headers: { 'Authorization': 'Bearer ' + settings.whatsapp_api_token, 'Content-Type': 'application/json' }
      }).catch(function() {});
    }
  } catch(e) {}
}

// ========== ORDERS ==========
const PAYMENT_CONFIG_CACHE_MS = 5 * 60 * 1000;
let cachedShippingSettings = { at: 0, threshold: null };

async function getFreeShippingThreshold() {
  if (Date.now() - cachedShippingSettings.at < PAYMENT_CONFIG_CACHE_MS) {
    return cachedShippingSettings.threshold;
  }
  let threshold = null;
  try {
    const { data: settings } = await supabase.from('settings').select('free_shipping_threshold').eq('id', 1).maybeSingle();
    if (settings) threshold = payment.toNumber(settings.free_shipping_threshold);
  } catch (e) {
    threshold = null;
  }
  cachedShippingSettings = { at: Date.now(), threshold };
  return threshold;
}

// Public payment configuration (QR image, account label, instructions).
// The free-shipping threshold is shared so the on-screen total always matches
// the total the server stores on the order.
async function buildPaymentConfigResponse() {
  const config = payment.getPaymentConfig();
  const threshold = await getFreeShippingThreshold();
  return Object.assign({}, config, {
    freeShippingThreshold: threshold === null ? payment.DEFAULT_FREE_SHIPPING_THRESHOLD : threshold
  });
}

app.get('/api/payment-config', async (req, res) => {
  res.json(await buildPaymentConfigResponse());
});

async function loadCouponForOrder(code, subtotal) {
  const couponCode = String(code || '').trim().toUpperCase();
  if (!couponCode) return null;
  const { data: coupon } = await supabase
    .from('coupons')
    .select('*')
    .eq('code', couponCode)
    .eq('is_active', 1)
    .maybeSingle();
  if (!coupon) throw new Error('That coupon code is not valid.');
  if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) throw new Error('That coupon has expired.');
  if (coupon.starts_at && new Date(coupon.starts_at) > new Date()) throw new Error('That coupon is not active yet.');
  const maxUses = payment.toNumber(coupon.max_uses);
  const usedCount = payment.toNumber(coupon.used_count) || 0;
  if (maxUses !== null && maxUses > 0 && usedCount >= maxUses) throw new Error('That coupon has reached its usage limit.');
  const minOrder = payment.toNumber(coupon.min_order_amount) || 0;
  if (subtotal < minOrder) throw new Error('This coupon requires a minimum order of Rs. ' + minOrder.toLocaleString() + '.');
  return coupon;
}

app.post('/api/orders', async (req, res) => {
  try {
    const body = req.body || {};
    const customer_name = String(body.customer_name || '').trim();
    const customer_phone = String(body.customer_phone || '').trim();
    const customer_email = String(body.customer_email || '').trim();

    if (!customer_name || !customer_phone) {
      return res.status(400).json({ error: 'Please provide your name and phone number.' });
    }
    if (!Array.isArray(body.items) || !body.items.length) {
      return res.status(400).json({ error: 'Your cart is empty.' });
    }

    const idemKey = String(body.idempotency_key || req.headers['idempotency-key'] || '').trim().slice(0, 100);
    if (idemKey) {
      const { data: existing } = await from('orders').select('*').eq('idempotency_key', idemKey).maybeSingle();
      if (existing) {
        return res.json({
          success: true,
          duplicate: true,
          order_id: existing.id,
          order_code: existing.order_code,
          tracking_token: existing.tracking_token,
          status: existing.status,
          status_label: orderWorkflow.customerLabel(existing.status),
          message: orderWorkflow.notificationMessage('request_received', existing),
          amount: orderWorkflow.money(existing.total_amount),
          totals: {
            subtotal: orderWorkflow.money(existing.subtotal),
            discount: orderWorkflow.money(existing.discount),
            delivery_fee: orderWorkflow.money(existing.delivery_fee),
            total_amount: orderWorkflow.money(existing.total_amount)
          }
        });
      }
    }

    const deliveryLocation = await deliveryLocations.getActiveById(body.delivery_location_id);
    if (!deliveryLocation) {
      return res.status(400).json({ error: 'Please select a delivery address from the list.' });
    }
    const customer_address = deliveryLocations.composeAddress(deliveryLocation, {
      address_details: body.customer_address_details || body.address_details,
      ward: body.customer_ward || body.address_ward,
      tole: body.customer_tole,
      landmark: body.customer_landmark
    });

    const result = await createOrderFromRequest({
      customer_name: customer_name,
      customer_phone: customer_phone,
      customer_email: customer_email,
      customer_address: customer_address,
      delivery_location_id: deliveryLocation.id,
      delivery_fee: deliveryLocation.delivery_fee,
      customer_city: body.customer_city || body.customer_district || '',
      customer_state: body.customer_state || body.customer_province || '',
      customer_landmark: body.customer_landmark || '',
      customer_latitude: body.customer_latitude,
      customer_longitude: body.customer_longitude,
      customer_location_accuracy: body.customer_location_accuracy,
      delivery_instructions: body.delivery_instructions || body.notes || '',
      notes: body.notes || '',
      items: body.items,
      shipping_method: body.shipping_method,
      coupon_code: body.coupon_code,
      payment_method: body.payment_method,
      idempotency_key: idemKey
    });

    res.json({
      success: true,
      order_id: result.order.id,
      order_code: result.order.order_code,
      tracking_token: result.order.tracking_token,
      status: 'REQUESTED',
      status_label: orderWorkflow.customerLabel('REQUESTED'),
      message: orderWorkflow.notificationMessage('request_received', result.order),
      amount: orderWorkflow.money(result.order.total_amount),
      totals: {
        subtotal: orderWorkflow.money(result.order.subtotal),
        discount: orderWorkflow.money(result.order.discount),
        delivery_fee: orderWorkflow.money(result.order.delivery_fee),
        total_amount: orderWorkflow.money(result.order.total_amount)
      },
      payment_method: result.order.payment_method,
      payment_status: 'UNPAID',
      payment_methods: Object.values(orderWorkflow.PAYMENT_METHODS),
      delivery_methods: Object.values(orderWorkflow.DELIVERY_METHODS)
    });
  } catch (err) {
    res.status(err && err.statusCode ? err.statusCode : 500).json({ error: err.message });
  }
});

// ========================================================================
// ORDER & DELIVERY WORKFLOW
// Manual confirmation model:
//   REQUEST -> review/verify -> final OFFER -> customer APPROVAL
//   -> CONFIRMED -> preparing -> delivery -> DELIVERED
// Orders are stored in the local database (see db.js ORDER_TABLES).
// ========================================================================

const LEGACY_ORDER_STATUS_MAP = {
  pending: 'REQUESTED',
  processing: 'PREPARING',
  confirmed: 'CONFIRMED',
  packed: 'PREPARING',
  shipped: 'DISPATCHED',
  out_for_delivery: 'DISPATCHED',
  delivered: 'DELIVERED',
  cancelled: 'CANCELLED',
  canceled: 'CANCELLED'
};

function httpError(message, code) {
  const err = new Error(message);
  err.statusCode = code || 400;
  return err;
}

function normalizeStatus(input) {
  const raw = String(input || '').trim();
  if (orderWorkflow.isKnownStatus(raw)) return raw;
  return LEGACY_ORDER_STATUS_MAP[raw.toLowerCase()] || null;
}

function mapDeliveryToWorkflow(value) {
  const resolved = payment.resolveDeliveryMethod(value);
  if (!resolved) return null;
  return { method: resolved.id, label: resolved.label, fee: payment.toNumber(resolved.cost) || 0 };
}

async function appendOrderTracking(orderId, opts) {
  const entry = {
    order_id: orderId,
    status: opts.status || '',
    type: opts.type || 'status',
    actor: opts.actor || 'system',
    visible: opts.visible === false ? 0 : 1,
    note: opts.note || ''
  };
  const { error } = await from('order_tracking').insert(entry);
  if (error) console.warn('order_tracking insert failed:', error.message);
  return entry;
}

function orderTrackingLink(order) {
  if (!order || !order.order_code || !order.tracking_token) return '/track.html';
  return '/track.html?code=' + encodeURIComponent(order.order_code) + '&token=' + encodeURIComponent(order.tracking_token);
}

async function getOrderRow(idOrCode) {
  const raw = String(idOrCode || '');
  // Hosted orders use a uuid primary key; local SQLite uses an integer one.
  // Anything that is neither is treated as the human-readable order code.
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw);
  const useId = isUuid || (!isSupabaseTable('orders') && /^\d+$/.test(raw));
  const query = from('orders').select('*');
  const { data, error } = await (useId ? query.eq('id', raw) : query.eq('order_code', raw)).maybeSingle();
  if (error) throw error;
  return data || null;
}

async function getLatestOffer(orderId) {
  const { data: offers } = await from('order_offers').select('*').eq('order_id', orderId).order('revision');
  return (offers && offers.length) ? offers[offers.length - 1] : null;
}

async function getOrderBundle(order) {
  if (!order) return null;
  const [itemsRes, trackingRes, offersRes, refundsRes] = await Promise.all([
    from('order_items').select('*').eq('order_id', order.id),
    from('order_tracking').select('*').eq('order_id', order.id).order('created_at'),
    from('order_offers').select('*').eq('order_id', order.id).order('revision'),
    from('order_refunds').select('*').eq('order_id', order.id).order('created_at')
  ]);
  const offers = offersRes.data || [];
  const bundle = Object.assign({}, order, {
    items: itemsRes.data || [],
    tracking: trackingRes.data || [],
    offers: offers,
    refunds: refundsRes.data || []
  });
  bundle.current_offer = offers.length ? offers[offers.length - 1] : null;
  return bundle;
}

// Fetch many order bundles with a fixed number of queries instead of four
// queries per order. The admin order list (and its 15s poll) would otherwise
// do 1 + 4N round-trips to Supabase and appear to hang with a few orders.
async function getOrderBundles(orders) {
  const list = (orders || []).filter(Boolean);
  if (!list.length) return [];
  const ids = list.map(function (o) { return o.id; });

  // PostgREST puts the `in` list in the URL, so fetch in chunks for large lists.
  async function fetchRows(table, orderColumn) {
    const rows = [];
    const chunkSize = 100;
    for (let i = 0; i < ids.length; i += chunkSize) {
      let q = from(table).select('*').in('order_id', ids.slice(i, i + chunkSize));
      if (orderColumn) q = q.order(orderColumn);
      const { data } = await q;
      if (data) rows.push.apply(rows, data);
    }
    return rows;
  }

  const [itemRows, trackingRows, offerRows, refundRows] = await Promise.all([
    fetchRows('order_items'),
    fetchRows('order_tracking', 'created_at'),
    fetchRows('order_offers', 'revision'),
    fetchRows('order_refunds', 'created_at')
  ]);
  function groupByOrder(rows) {
    const map = {};
    for (const row of rows || []) {
      const key = String(row.order_id);
      if (!map[key]) map[key] = [];
      map[key].push(row);
    }
    return map;
  }
  const itemsMap = groupByOrder(itemRows);
  const trackingMap = groupByOrder(trackingRows);
  const offersMap = groupByOrder(offerRows);
  const refundsMap = groupByOrder(refundRows);
  return list.map(function (order) {
    const key = String(order.id);
    const offers = offersMap[key] || [];
    const bundle = Object.assign({}, order, {
      items: itemsMap[key] || [],
      tracking: trackingMap[key] || [],
      offers: offers,
      refunds: refundsMap[key] || []
    });
    bundle.current_offer = offers.length ? offers[offers.length - 1] : null;
    return bundle;
  });
}

function customerOrderView(bundle) {
  if (!bundle) return null;
  const meta = orderWorkflow.statusMeta(bundle.status);
  return {
    order_code: bundle.order_code,
    status: bundle.status,
    status_label: meta.customerLabel,
    status_description: meta.description,
    status_color: meta.color,
    status_step: meta.step,
    progress: orderWorkflow.PROGRESS_SEQUENCE,
    created_at: bundle.created_at,
    updated_at: bundle.updated_at,
    customer_name: bundle.customer_name,
    customer_city: bundle.customer_city,
    customer_state: bundle.customer_state,
    items: (bundle.items || []).map(function (i) {
      return { product_name: i.product_name, quantity: i.quantity, unit_price: i.unit_price, size: i.size, color: i.color };
    }),
    subtotal: bundle.subtotal,
    discount: bundle.discount,
    delivery_fee: bundle.delivery_fee,
    total: bundle.total_amount,
    delivery_label: bundle.delivery_label,
    delivery_eta: bundle.delivery_eta,
    payment_method: bundle.payment_method,
    payment_status: bundle.payment_status,
    payment_status_label: orderWorkflow.paymentLabel(bundle.payment_status),
    offer: bundle.current_offer ? {
      revision: bundle.current_offer.revision,
      subtotal: bundle.current_offer.subtotal,
      discount: bundle.current_offer.discount,
      delivery_label: bundle.current_offer.delivery_label,
      delivery_fee: bundle.current_offer.delivery_fee,
      delivery_eta: bundle.current_offer.delivery_eta,
      total: bundle.current_offer.total,
      message: bundle.current_offer.message,
      status: bundle.current_offer.status,
      expires_at: bundle.offer_expires_at
    } : null,
    timeline: (bundle.tracking || []).filter(function (t) { return t.visible !== 0; }).map(function (t) {
      return { status: t.status, label: orderWorkflow.customerLabel(t.status), note: t.note, created_at: t.created_at };
    })
  };
}

async function adjustCouponUsage(code, delta) {
  const couponCode = String(code || '').trim().toUpperCase();
  if (!couponCode) return;
  try {
    const { data: couponRow } = await supabase.from('coupons').select('*').eq('code', couponCode).maybeSingle();
    if (!couponRow) return;
    const next = Math.max(0, (payment.toNumber(couponRow.used_count) || 0) + delta);
    await supabase.from('coupons').update({ used_count: next }).eq('id', couponRow.id);
  } catch (e) {}
}

async function recordCustomer(order) {
  if (!order || !order.customer_phone) return;
  try {
    const amt = orderWorkflow.money(order.total_amount);
    const { data: existing } = await supabase.from('customers').select('*').eq('phone', order.customer_phone).maybeSingle();
    if (existing) {
      await supabase.from('customers').update({
        total_orders: (payment.toNumber(existing.total_orders) || 0) + 1,
        total_spent: String((payment.toNumber(existing.total_spent) || 0) + amt)
      }).eq('id', existing.id);
    } else {
      await supabase.from('customers').insert({
        name: order.customer_name, email: order.customer_email || '', phone: order.customer_phone,
        address: order.customer_address, total_orders: 1, total_spent: amt
      });
    }
  } catch (e) {}
}

function parseCoordinate(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return number;
}

async function createOrderFromRequest(input) {
  const productIds = Array.from(new Set((input.items || []).map(function (i) {
    return String((i && i.product_id) || '').trim();
  }).filter(Boolean)));
  if (!productIds.length) throw httpError('Your cart is empty.');

  const { data: products, error: productsError } = await supabase.from('products').select('*').in('id', productIds);
  if (productsError) throw productsError;
  const productsById = new Map((products || []).map(function (p) { return [String(p.id), p]; }));

  let variantsByProduct = new Map();
  try {
    variantsByProduct = await variantService.getVariantsForProducts(productIds);
  } catch (variantErr) {
    console.warn('Could not load variants while creating order:', variantErr.message);
  }

  let orderItems;
  try {
    orderItems = payment.buildOrderItems(productsById, input.items, variantsByProduct);
  } catch (itemErr) {
    throw httpError(itemErr.message, itemErr.statusCode || 400);
  }

  const requestedDelivery = mapDeliveryToWorkflow(input.shipping_method) || { method: 'standard', label: 'Standard Delivery', fee: 0 };
  const locationFee = payment.toNumber(input.delivery_fee);
  const baseDeliveryFee = locationFee === null ? 0 : Math.max(0, locationFee);
  const upgradeFee = requestedDelivery.method === 'standard' ? 0 : requestedDelivery.fee;
  const effectiveDeliveryFee = baseDeliveryFee + upgradeFee;
  const freeShippingThreshold = await getFreeShippingThreshold();
  const itemSubtotal = payment.round2(orderItems.reduce(function (s, i) {
    return s + (payment.toNumber(i.unit_price) || 0) * i.quantity;
  }, 0));

  let coupon = null;
  try {
    coupon = await loadCouponForOrder(input.coupon_code, itemSubtotal);
  } catch (couponErr) {
    throw httpError(couponErr.message);
  }

  const totals = payment.computeOrderTotals(orderItems, { id: requestedDelivery.method, cost: effectiveDeliveryFee }, freeShippingThreshold, coupon);
  const paymentMethodKey = payment.normalizePaymentMethod(input.payment_method) || 'online';
  const customerLatitude = parseCoordinate(input.customer_latitude, -90, 90);
  const customerLongitude = parseCoordinate(input.customer_longitude, -180, 180);
  const customerLocationAccuracy = parseCoordinate(input.customer_location_accuracy, 0, 1000000);
  const deliveryInstructions = String(input.delivery_instructions || '').trim().slice(0, 1000);

  const orderPayload = {
    order_code: orderWorkflow.generateOrderCode(),
    tracking_token: orderWorkflow.generateTrackingToken(),
    customer_name: String(input.customer_name || '').trim(),
    customer_phone: String(input.customer_phone || '').trim(),
    customer_email: String(input.customer_email || '').trim(),
    customer_address: String(input.customer_address || '').trim(),
    delivery_location_id: input.delivery_location_id || null,
    customer_city: String(input.customer_city || '').trim(),
    customer_state: String(input.customer_state || '').trim(),
    customer_landmark: String(input.customer_landmark || '').trim(),
    customer_latitude: customerLatitude,
    customer_longitude: customerLongitude,
    customer_location_accuracy: customerLocationAccuracy,
    delivery_instructions: deliveryInstructions,
    subtotal: payment.toNumber(totals.subtotal) || 0,
    discount: payment.toNumber(totals.discount) || 0,
    coupon_code: coupon ? coupon.code : '',
    shipping_cost: payment.toNumber(totals.shipping_cost) || 0,
    total_amount: payment.toNumber(totals.total_amount) || 0,
    shipping_method: requestedDelivery.method,
    delivery_label: requestedDelivery.label + ' (to be confirmed)',
    delivery_fee: payment.toNumber(totals.shipping_cost) || 0,
    delivery_eta: '',
    status: 'REQUESTED',
    payment_method: paymentMethodKey,
    payment_status: 'UNPAID',
    notes: String(input.notes || '').trim().slice(0, 1000),
    admin_notes: '',
    offer_status: 'none',
    offer_revision: 0,
    idempotency_key: String(input.idempotency_key || '').trim().slice(0, 100)
  };

  const orderInsertResult = from('orders').insert(orderPayload);
  const orderInsertQuery = orderInsertResult && typeof orderInsertResult.select === 'function'
    ? orderInsertResult.select()
    : orderInsertResult;
  const { data: inserted, error: orderError } = await orderInsertQuery;
  if (orderError) throw orderError;
  if (!inserted || !inserted[0]) throw new Error('Could not save the order. Please try again.');
  const order = inserted[0];

  for (const item of orderItems) {
    const itemPayload = {
      order_id: order.id,
      product_id: item.product_id,
      product_name: item.product_name,
      quantity: item.quantity,
      unit_price: payment.toNumber(item.unit_price) || 0,
      size: item.size || '',
      color: item.color || '',
      image_url: item.image_url || ''
    };
    let itemResult = await from('order_items').insert(itemPayload);
    if (itemResult.error && /image_url/i.test(itemResult.error.message || '')) {
      console.warn('order_items.image_url is missing. Run supabase-migration-order-item-image.sql to save selected product photos.');
      const fallbackPayload = Object.assign({}, itemPayload);
      delete fallbackPayload.image_url;
      itemResult = await from('order_items').insert(fallbackPayload);
    }
    if (itemResult.error) {
      await from('order_items').delete().eq('order_id', order.id);
      await from('orders').delete().eq('id', order.id);
      throw new Error('Could not save the order items. Please try again.');
    }
  }

  if (coupon) await adjustCouponUsage(coupon.code, 1);

  await appendOrderTracking(order.id, {
    status: 'REQUESTED',
    actor: 'customer',
    note: 'Order request received. We will verify stock and delivery options before sending the final price.'
  });

  try {
    const { data: settings } = await supabase.from('settings').select('*').eq('id', 1).maybeSingle();
    if (settings) {
      const wa = orderWorkflow.buildWhatsAppUrl(settings.whatsapp_number || settings.store_phone, orderWorkflow.notificationMessage('request_received', order));
      if (wa) console.log('Order request WhatsApp link:', wa);
      sendOrderEmail(order, orderItems, settings);
      sendOrderWhatsApp(order, orderItems, settings);
    }
  } catch (e) {}

  await push.notifyAdmins({
    title: 'New order request',
    body: order.order_code + ' · ' + order.customer_name + ' · Rs. ' + orderWorkflow.money(order.total_amount),
    data: { type: 'admin_new_order', order_id: order.id, link: '/admin' }
  });

  return { order: order, orderItems: orderItems, totals: totals, coupon: coupon };
}

// Public order tracking: requires order code + private token.
app.get('/api/orders/track', async (req, res) => {
  try {
    const code = String(req.query.code || '').trim().toUpperCase();
    const token = String(req.query.token || '').trim();
    if (!code || !token) return res.status(400).json({ error: 'Order code and tracking link are required.' });
    const { data: order } = await from('orders').select('*').eq('order_code', code).maybeSingle();
    if (!order || !orderWorkflow.safeEquals(order.tracking_token, token)) {
      return res.status(404).json({ error: 'We could not find an order for those details.' });
    }
    res.json(customerOrderView(await getOrderBundle(order)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/orders', adminMiddleware, async (req, res) => {
  try {
    const { status, phone } = req.query;
    let query = from('orders').select('*').order('created_at', { ascending: false });
    if (status && status !== 'all') {
      const norm = normalizeStatus(status);
      if (norm) query = query.eq('status', norm);
    }
    if (phone) query = query.eq('customer_phone', phone);
    const { data: orders, error } = await query;
    if (error) throw error;
    res.json(await getOrderBundles(orders));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/orders/:id', async (req, res) => {
  try {
    const order = await getOrderRow(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    let isAdmin = false;
    try {
      const header = req.headers.authorization;
      if (header && header.startsWith('Bearer ')) {
        const u = jwt.verify(header.split(' ')[1], JWT_SECRET);
        isAdmin = !!(u && u.role === 'admin');
      }
    } catch (e) {}
    const token = String(req.query.token || req.headers['x-order-token'] || '').trim();
    if (!isAdmin) {
      if (!token || !orderWorkflow.safeEquals(order.tracking_token, token)) {
        return res.status(403).json({ error: 'Not allowed' });
      }
      return res.json(customerOrderView(await getOrderBundle(order)));
    }
    res.json(await getOrderBundle(order));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: change order status (validated transitions).
app.put('/api/orders/:id/status', adminMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    const target = normalizeStatus(body.status);
    if (!target) return res.status(400).json({ error: 'Unknown status.' });
    const order = await getOrderRow(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.status === target) return res.json({ success: true, status: target });
    if (!orderWorkflow.canTransition(order.status, target)) {
      return res.status(400).json({ error: 'Cannot change status from ' + order.status + ' to ' + target + '.' });
    }

    let reserved = false;
    if (target === 'CONFIRMED') {
      try {
        await variantService.reserveOrderStock(order);
        reserved = true;
      } catch (stockErr) {
        return res.status(stockErr.statusCode || 409).json({ error: stockErr.message });
      }
    }

    const patch = { status: target, updated_at: new Date().toISOString() };
    if (target === 'CONFIRMED' && !order.approved_at) patch.approved_at = new Date().toISOString();
    const { error } = await from('orders').update(patch).eq('id', order.id);
    if (error) {
      if (reserved) await variantService.releaseOrderStock(order).catch(function () {});
      throw error;
    }

    if (target === 'CANCELLED' || target === 'REFUNDED') {
      try {
        await variantService.releaseOrderStock(order);
      } catch (stockErr) {
        console.warn('Could not release stock for order ' + order.order_code + ':', stockErr.message);
      }
    }

    await appendOrderTracking(order.id, {
      status: target,
      actor: 'admin',
      note: body.note || ('Status updated to ' + orderWorkflow.statusMeta(target).staffLabel)
    });
    const meta = orderWorkflow.statusMeta(target);
    await push.notifyCustomer(order, {
      title: meta.customerLabel,
      body: 'Order ' + order.order_code + ': ' + (body.note || meta.description),
      data: { type: 'order_status', order_id: order.id, status: target, link: orderTrackingLink(order) }
    });
    res.json({ success: true, status: target });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: send/replace the final offer (price + delivery + payment options).
app.put('/api/orders/:id/offer', adminMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    const order = await getOrderRow(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.status === 'CANCELLED' || order.status === 'REFUNDED') {
      return res.status(400).json({ error: 'This order is closed.' });
    }

    const { data: items } = await from('order_items').select('*').eq('order_id', order.id);
    const subtotal = orderWorkflow.round2((items || []).reduce(function (s, i) {
      return s + (orderWorkflow.toNumber(i.unit_price) || 0) * (i.quantity || 0);
    }, 0));

    const dm = orderWorkflow.DELIVERY_METHODS[body.delivery_method] || orderWorkflow.DELIVERY_METHODS.local_rider;
    const fee = Math.max(0, orderWorkflow.money(body.delivery_fee));
    const discount = Math.max(0, Math.min(orderWorkflow.money(body.discount), subtotal));
    const total = orderWorkflow.round2(Math.max(0, subtotal - discount) + fee);
    const paymentMethods = (Array.isArray(body.payment_methods) && body.payment_methods.length)
      ? body.payment_methods.filter(function (k) { return orderWorkflow.PAYMENT_METHODS[k]; })
      : ['online', 'cash_on_delivery'];
    const eta = String(body.delivery_eta || '').trim().slice(0, 120);
    const message = String(body.message || '').trim().slice(0, 1000);
    const expiresAt = orderWorkflow.computeExpiry(body.expiry_hours);
    const revision = (order.offer_revision || 0) + 1;

    const { error: offerError } = await from('order_offers').insert({
      order_id: order.id,
      revision: revision,
      subtotal: subtotal,
      discount: discount,
      delivery_method: dm.key,
      delivery_label: dm.label,
      delivery_fee: fee,
      delivery_eta: eta,
      total: total,
      payment_method: String(body.payment_method || '').trim(),
      payment_methods: paymentMethods.join(','),
      message: message,
      status: 'sent'
    });
    if (offerError) throw offerError;

    const patch = {
      status: 'AWAITING_APPROVAL',
      offer_status: 'sent',
      offer_revision: revision,
      offer_expires_at: expiresAt,
      subtotal: subtotal,
      discount: discount,
      delivery_fee: fee,
      delivery_label: dm.label,
      delivery_eta: eta,
      total_amount: total,
      shipping_cost: fee,
      shipping_method: dm.key,
      updated_at: new Date().toISOString()
    };
    const { error } = await from('orders').update(patch).eq('id', order.id);
    if (error) throw error;

    await appendOrderTracking(order.id, {
      status: 'AWAITING_APPROVAL',
      actor: 'admin',
      note: message || ('Final offer sent: Rs. ' + total + ' including delivery. Awaiting customer approval.')
    });

    await push.notifyCustomer(order, {
      title: 'Final offer ready',
      body: 'Order ' + order.order_code + ': Rs. ' + total + ' including delivery. Tap to review and approve.',
      data: { type: 'order_offer', order_id: order.id, link: orderTrackingLink(order) }
    });

    res.json({ success: true, offer: patch });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: save internal notes.
app.put('/api/orders/:id/notes', adminMiddleware, async (req, res) => {
  try {
    const order = await getOrderRow(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const adminNotes = String((req.body && req.body.admin_notes) || '').trim().slice(0, 2000);
    const { error } = await from('orders').update({ admin_notes: adminNotes, updated_at: new Date().toISOString() }).eq('id', order.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Customer: approve the final offer.
app.post('/api/orders/:id/approve', async (req, res) => {
  try {
    const order = await getOrderRow(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const token = String((req.body && req.body.tracking_token) || req.query.token || req.headers['x-order-token'] || '').trim();
    if (!order.tracking_token || !orderWorkflow.safeEquals(order.tracking_token, token)) {
      return res.status(403).json({ error: 'This link is not valid for that order.' });
    }
    if (orderWorkflow.APPROVED_STATUSES.indexOf(order.status) !== -1) {
      return res.json({ success: true, status: order.status, message: 'This order is already confirmed.' });
    }
    if (order.offer_status !== 'sent') return res.status(400).json({ error: 'There is no offer waiting for your approval yet.' });
    if (orderWorkflow.isOfferExpired(order)) return res.status(400).json({ error: 'This offer has expired. Please contact the shop to resend it.' });
    if (!orderWorkflow.canTransition(order.status, 'CONFIRMED')) return res.status(400).json({ error: 'This order cannot be approved right now.' });

    const now = new Date().toISOString();
    let reserved = false;
    try {
      await variantService.reserveOrderStock(order);
      reserved = true;
    } catch (stockErr) {
      return res.status(stockErr.statusCode || 409).json({ error: stockErr.message });
    }

    const { error } = await from('orders').update({ status: 'CONFIRMED', offer_status: 'approved', approved_at: now, updated_at: now }).eq('id', order.id);
    if (error) {
      if (reserved) await variantService.releaseOrderStock(order).catch(function () {});
      throw error;
    }
    const latest = await getLatestOffer(order.id);
    if (latest) await from('order_offers').update({ status: 'approved', responded_at: now }).eq('id', latest.id);
    await appendOrderTracking(order.id, { status: 'CONFIRMED', actor: 'customer', note: 'Customer approved the final offer. Order confirmed.' });
    await recordCustomer(order);

    await push.notifyAdmins({
      title: 'Customer approved order',
      body: order.order_code + ' · Rs. ' + orderWorkflow.money(order.total_amount) + '. Start preparing the order.',
      data: { type: 'admin_order_approved', order_id: order.id, link: '/admin' }
    });

    res.json({ success: true, status: 'CONFIRMED', message: orderWorkflow.notificationMessage('approved', order) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Customer: decline the offer (cancels the request, no charge).
app.post('/api/orders/:id/decline', async (req, res) => {
  try {
    const order = await getOrderRow(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const token = String((req.body && req.body.tracking_token) || req.query.token || req.headers['x-order-token'] || '').trim();
    if (!order.tracking_token || !orderWorkflow.safeEquals(order.tracking_token, token)) {
      return res.status(403).json({ error: 'This link is not valid for that order.' });
    }
    if (orderWorkflow.CUSTOMER_CANCELLABLE.indexOf(order.status) === -1) {
      return res.status(400).json({ error: 'This order can no longer be declined here. Please contact the shop.' });
    }
    const now = new Date().toISOString();
    const reason = String((req.body && req.body.reason) || '').trim().slice(0, 300);
    const { error } = await from('orders').update({ status: 'CANCELLED', offer_status: 'declined', declined_at: now, cancel_reason: reason, cancelled_by: 'customer', updated_at: now }).eq('id', order.id);
    if (error) throw error;
    const latest = await getLatestOffer(order.id);
    if (latest) await from('order_offers').update({ status: 'declined', responded_at: now }).eq('id', latest.id);
    if (order.coupon_code) await adjustCouponUsage(order.coupon_code, -1);
    await appendOrderTracking(order.id, { status: 'CANCELLED', actor: 'customer', note: reason ? 'Customer declined: ' + reason : 'Customer declined the offer.' });
    await push.notifyAdmins({
      title: 'Customer declined order',
      body: order.order_code + (reason ? ' · ' + reason : ' · The offer was declined.'),
      data: { type: 'admin_order_declined', order_id: order.id, link: '/admin' }
    });
    res.json({ success: true, status: 'CANCELLED', message: orderWorkflow.notificationMessage('declined', order) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Customer: request a change instead of approving.
app.post('/api/orders/:id/request-change', async (req, res) => {
  try {
    const order = await getOrderRow(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const token = String((req.body && req.body.tracking_token) || req.query.token || req.headers['x-order-token'] || '').trim();
    if (!order.tracking_token || !orderWorkflow.safeEquals(order.tracking_token, token)) {
      return res.status(403).json({ error: 'This link is not valid for that order.' });
    }
    const message = String((req.body && req.body.message) || '').trim().slice(0, 1000);
    if (!message) return res.status(400).json({ error: 'Please describe the change you need.' });
    if (['AWAITING_APPROVAL', 'UNDER_REVIEW', 'DELIVERY_CHECK', 'REQUESTED'].indexOf(order.status) === -1) {
      return res.status(400).json({ error: 'This order can no longer be changed here. Please contact the shop.' });
    }
    const now = new Date().toISOString();
    const { error } = await from('orders').update({ status: 'UNDER_REVIEW', offer_status: 'change_requested', admin_notes: message, updated_at: now }).eq('id', order.id);
    if (error) throw error;
    await appendOrderTracking(order.id, { status: 'UNDER_REVIEW', type: 'message', actor: 'customer', note: message });
    await push.notifyAdmins({
      title: 'Customer requested a change',
      body: order.order_code + ' · ' + message,
      data: { type: 'admin_order_change', order_id: order.id, link: '/admin' }
    });
    res.json({ success: true, status: 'UNDER_REVIEW' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== PAYMENT SUBMISSION (customer) ==========
// "I Have Paid" only flags the order as pending verification - never auto-verified.
app.post('/api/orders/:id/payment-submit', async (req, res) => {
  try {
    const token = String((req.body && req.body.payment_token) || req.query.token || req.headers['x-order-token'] || '').trim();
    if (!token) return res.status(400).json({ error: 'Missing payment token' });
    const order = await getOrderRow(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (!order.tracking_token || !orderWorkflow.safeEquals(order.tracking_token, token)) {
      return res.status(403).json({ error: 'Invalid payment token' });
    }
    if (['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'DISPATCHED'].indexOf(order.status) === -1) {
      return res.status(400).json({ error: 'You can submit payment once the order is confirmed.' });
    }
    const current = order.payment_status || 'UNPAID';
    if (current === 'PAID') return res.json({ success: true, payment_status: 'PAID', message: 'Payment already verified.' });
    if (current === 'PAYMENT_PENDING') return res.json({ success: true, payment_status: 'PAYMENT_PENDING', message: 'Payment already submitted.' });

    const reference = String((req.body && req.body.payment_reference) || '').trim().slice(0, 120);
    const { error } = await from('orders').update({
      payment_status: 'PAYMENT_PENDING',
      payment_reference: reference,
      payment_submitted_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }).eq('id', order.id);
    if (error) throw error;
    await appendOrderTracking(order.id, {
      status: order.status,
      type: 'payment',
      actor: 'customer',
      note: 'Customer says they have paid' + (reference ? ' (ref ' + reference + ')' : '') + '. Awaiting verification.'
    });
    await push.notifyAdmins({
      title: 'Payment submitted',
      body: order.order_code + ' · Rs. ' + orderWorkflow.money(order.total_amount) + (reference ? ' · ref ' + reference : '') + '. Please verify.',
      data: { type: 'admin_payment_submitted', order_id: order.id, link: '/admin' }
    });
    res.json({
      success: true,
      payment_status: 'PAYMENT_PENDING',
      message: 'Thank you. Our team will verify your payment shortly.',
      amount: orderWorkflow.money(order.total_amount)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== PAYMENT VERIFICATION (admin) ==========
app.put('/api/orders/:id/payment-status', adminMiddleware, async (req, res) => {
  try {
    const raw = String((req.body && req.body.payment_status) || '').trim();
    const note = String((req.body && req.body.note) || '').trim().slice(0, 300);
    const legacyMap = {
      verified: 'PAID', paid: 'PAID', submitted: 'PAYMENT_PENDING', pending: 'UNPAID', rejected: 'UNPAID',
      refunded: 'REFUNDED', refund_pending: 'REFUND_PENDING', partially_refunded: 'PARTIALLY_REFUNDED'
    };
    const status = orderWorkflow.isKnownPaymentStatus(raw) ? raw : legacyMap[raw.toLowerCase()];
    if (!status) return res.status(400).json({ error: 'Invalid payment status' });

    const order = await getOrderRow(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const patch = { payment_status: status, payment_note: note, updated_at: new Date().toISOString() };
    if (status === 'PAID') { patch.payment_verified_at = new Date().toISOString(); patch.paid_amount = orderWorkflow.money(order.total_amount); }
    if (status === 'UNPAID') patch.payment_verified_at = '';
    const { error } = await from('orders').update(patch).eq('id', order.id);
    if (error) throw error;
    await appendOrderTracking(order.id, { status: order.status, type: 'payment', actor: 'admin', note: note || ('Payment marked as ' + orderWorkflow.paymentLabel(status)) });
    const paymentTitle = status === 'PAID' ? 'Payment verified'
      : status === 'UNPAID' ? 'Payment not verified'
      : status === 'REFUND_PENDING' ? 'Refund in progress'
      : (status === 'REFUNDED' || status === 'PARTIALLY_REFUNDED') ? 'Refund update'
      : 'Payment update';
    await push.notifyCustomer(order, {
      title: paymentTitle,
      body: 'Order ' + order.order_code + ' · ' + (note || orderWorkflow.paymentLabel(status)),
      data: { type: 'payment_status', order_id: order.id, status: status, link: orderTrackingLink(order) }
    });
    res.json({ success: true, payment_status: status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== REFUNDS (admin) ==========
app.post('/api/orders/:id/refund', adminMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    const order = await getOrderRow(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const amount = orderWorkflow.money(body.amount);
    if (amount <= 0) return res.status(400).json({ error: 'Enter a refund amount greater than zero.' });
    const { data: refundRow, error } = await from('order_refunds').insert({
      order_id: order.id,
      amount: amount,
      reason: String(body.reason || '').trim().slice(0, 300),
      method: String(body.method || '').trim().slice(0, 80),
      reference: String(body.reference || '').trim().slice(0, 120),
      status: 'pending'
    });
    if (error) throw error;
    const patch = { payment_status: 'REFUND_PENDING', updated_at: new Date().toISOString() };
    if (orderWorkflow.canTransition(order.status, 'REFUND_PENDING')) patch.status = 'REFUND_PENDING';
    await from('orders').update(patch).eq('id', order.id);
    await appendOrderTracking(order.id, { status: patch.status || order.status, type: 'payment', actor: 'admin', note: 'Refund of Rs. ' + amount + ' initiated.' + (body.reason ? ' Reason: ' + body.reason : '') });
    await push.notifyCustomer(order, {
      title: 'Refund started',
      body: 'Order ' + order.order_code + ' · Rs. ' + amount + ' refund initiated.',
      data: { type: 'refund', order_id: order.id, link: orderTrackingLink(order) }
    });
    res.json({ success: true, refund: (refundRow && refundRow[0]) || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/orders/:id/refund/:refundId/complete', adminMiddleware, async (req, res) => {
  try {
    const order = await getOrderRow(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const now = new Date().toISOString();
    const reference = String((req.body && req.body.reference) || '').trim().slice(0, 120);
    await from('order_refunds').update({ status: 'completed', completed_at: now, reference: reference }).eq('id', String(req.params.refundId));
    const { data: refunds } = await from('order_refunds').select('*').eq('order_id', order.id);
    const totalRefunded = (refunds || []).filter(function (r) { return r.status === 'completed'; }).reduce(function (s, r) {
      return s + (orderWorkflow.toNumber(r.amount) || 0);
    }, 0);
    const paid = orderWorkflow.money(order.paid_amount) || orderWorkflow.money(order.total_amount);
    const patch = { refund_amount: orderWorkflow.round2(totalRefunded), updated_at: now };
    patch.payment_status = (paid > 0 && totalRefunded >= paid) ? 'REFUNDED' : (totalRefunded > 0 ? 'PARTIALLY_REFUNDED' : order.payment_status);
    if (patch.payment_status === 'REFUNDED' && orderWorkflow.canTransition(order.status, 'REFUNDED')) patch.status = 'REFUNDED';
    await from('orders').update(patch).eq('id', order.id);
    if (patch.status === 'REFUNDED') {
      try {
        await variantService.releaseOrderStock(order);
      } catch (stockErr) {
        console.warn('Could not release stock for refunded order ' + order.order_code + ':', stockErr.message);
      }
    }
    await appendOrderTracking(order.id, { status: patch.status || order.status, type: 'payment', actor: 'admin', note: 'Refund completed. Total refunded: Rs. ' + orderWorkflow.round2(totalRefunded) + '.' });
    await push.notifyCustomer(order, {
      title: 'Refund completed',
      body: 'Order ' + order.order_code + ' · Total refunded: Rs. ' + orderWorkflow.round2(totalRefunded) + '.',
      data: { type: 'refund', order_id: order.id, link: orderTrackingLink(order) }
    });
    res.json({ success: true, refunded: orderWorkflow.round2(totalRefunded) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/orders/:id', adminMiddleware, async (req, res) => {
  try {
    const order = await getOrderRow(req.params.id);
    if (order && (order.stock_reserved === 1 || order.stock_reserved === true)) {
      try {
        await variantService.releaseOrderStock(order);
      } catch (stockErr) {
        console.warn('Could not release stock before deleting order ' + order.order_code + ':', stockErr.message);
      }
    }
    await from('order_tracking').delete().eq('order_id', req.params.id);
    await from('order_items').delete().eq('order_id', req.params.id);
    await from('order_offers').delete().eq('order_id', req.params.id);
    await from('order_refunds').delete().eq('order_id', req.params.id);
    const { error } = await from('orders').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== ORDER TRACKING ==========
app.get('/api/orders/:id/tracking', async (req, res) => {
  try {
    const order = await getOrderRow(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const { data: tracking } = await from('order_tracking').select('*').eq('order_id', order.id).order('created_at');
    res.json((tracking || []).filter(function (t) { return t.visible !== 0; }).map(function (t) {
      return { status: t.status, label: orderWorkflow.customerLabel(t.status), note: t.note, created_at: t.created_at };
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== RETURN REQUESTS ==========
app.post('/api/return-requests', async (req, res) => {
  try {
    const { order_id, customer_name, customer_phone, customer_email, reason, details } = req.body;
    if (!order_id || !customer_name || !customer_phone || !reason) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    const { error } = await supabase.from('return_requests').insert({
      order_id, customer_name, customer_phone, customer_email: customer_email || '',
      reason, details: details || ''
    });
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/return-requests', adminMiddleware, async (req, res) => {
  try {
    const { data: requests, error } = await supabase.from('return_requests').select('*').order('id', { ascending: false });
    if (error) throw error;
    res.json(requests || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/return-requests/:id/status', adminMiddleware, async (req, res) => {
  try {
    const { status } = req.body;
    if (!status) return res.status(400).json({ error: 'Status is required' });
    const { error } = await supabase.from('return_requests').update({ status }).eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/return-requests/:id', adminMiddleware, async (req, res) => {
  try {
    const { error } = await supabase.from('return_requests').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== WISHLIST ==========
app.get('/api/wishlist', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { data: wishlist, error } = await supabase
      .from('wishlist')
      .select('*')
      .eq('session_id', sessionId)
      .order('created_at', { ascending: false });
    if (error) throw error;
    if (!wishlist || !wishlist.length) return res.json([]);
    const ids = wishlist.map(w => w.product_id).filter(Boolean);
    const { data: products } = await supabase
      .from('products')
      .select('*')
      .in('id', ids);
    const prodMap = {};
    (products || []).forEach(p => { prodMap[String(p.id)] = p; });
    res.json(wishlist.map(w => {
      const p = prodMap[String(w.product_id)];
      return p ? { ...p, wishlist_id: w.id } : null;
    }).filter(Boolean));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/wishlist', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { product_id } = req.body;
    if (!product_id) return res.status(400).json({ error: 'Product ID required' });
    const { data: existing } = await supabase.from('wishlist').select('id').eq('session_id', sessionId).eq('product_id', product_id).maybeSingle();
    if (!existing) {
      const { error } = await supabase.from('wishlist').insert({ session_id: sessionId, product_id });
      if (error) throw error;
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/wishlist/:product_id', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { error } = await supabase.from('wishlist').delete().eq('session_id', sessionId).eq('product_id', req.params.product_id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== RECENTLY VIEWED ==========
app.get('/api/recently-viewed', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { data: recent, error } = await supabase
      .from('recently_viewed')
      .select('*')
      .eq('session_id', sessionId)
      .order('viewed_at', { ascending: false })
      .limit(20);
    if (error) throw error;
    if (!recent || !recent.length) return res.json([]);
    const ids = recent.map(r => r.product_id).filter(Boolean);
    const { data: products } = await supabase
      .from('products')
      .select('*')
      .in('id', ids);
    const prodMap = {};
    (products || []).forEach(p => { prodMap[String(p.id)] = p; });
    res.json(recent.map(r => prodMap[String(r.product_id)]).filter(Boolean));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/recently-viewed', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { product_id } = req.body;
    if (!product_id) return res.status(400).json({ error: 'Product ID required' });
    await supabase.from('recently_viewed').delete().eq('session_id', sessionId).eq('product_id', product_id);
    await supabase.from('recently_viewed').insert({ session_id: sessionId, product_id });
    const { data: all } = await supabase.from('recently_viewed').select('id').eq('session_id', sessionId).order('viewed_at', { ascending: false });
    if (all && all.length > 50) {
      const toDelete = all.slice(50).map(function(r) { return r.id; });
      await supabase.from('recently_viewed').delete().in('id', toDelete);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== REVIEWS ==========
app.get('/api/products/:id/reviews', async (req, res) => {
  try {
    const { data: reviews, error } = await supabase.from('reviews').select('*').eq('product_id', req.params.id).eq('status', 'approved').order('created_at', { ascending: false });
    if (error) throw error;
    res.json(reviews || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/reviews', async (req, res) => {
  try {
    const { product_id, customer_name, customer_email, rating, title, comment, size, color } = req.body;
    if (!product_id || !customer_name || !rating) {
      return res.status(400).json({ error: 'Product ID, name, and rating are required' });
    }
    await supabase.from('reviews').insert({
      product_id, customer_name, customer_email: customer_email || '',
      rating, title: title || '', comment: comment || '',
      size: size || '', color: color || '', status: 'pending'
    });

    await syncProductReviewStats(product_id);
    invalidateProductCaches();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/reviews/:id', async (req, res) => {
  try {
    const { data: review, error } = await supabase.from('reviews').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!review) return res.status(404).json({ error: 'Review not found' });
    res.json(review);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/reviews/:id/update', async (req, res) => {
  try {
    const { customer_name, customer_email, rating, title, comment, size, color } = req.body;
    if (!customer_name || !rating) return res.status(400).json({ error: 'Name and rating are required' });
    await supabase.from('reviews').update({
      customer_name, customer_email: customer_email || '', rating,
      title: title || '', comment: comment || '', size: size || '',
      color: color || '', status: 'pending'
    }).eq('id', req.params.id);
    invalidateProductCaches();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/reviews/:id/remove', async (req, res) => {
  try {
    const { data: review, error: findError } = await supabase.from('reviews').select('*').eq('id', req.params.id).maybeSingle();
    if (findError) throw findError;
    if (!review) return res.status(404).json({ error: 'Review not found' });
    await supabase.from('reviews').delete().eq('id', req.params.id);
    await syncProductReviewStats(review.product_id);
    invalidateProductCaches();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/reviews', adminMiddleware, async (req, res) => {
  try {
    const { status } = req.query;
    let query = supabase.from('reviews').select('*').order('created_at', { ascending: false });
    if (status) query = query.eq('status', status);
    const { data: reviews, error } = await query;
    if (error) throw error;
    const productIds = [...new Set((reviews || []).map(function(r) { return r.product_id; }).filter(Boolean))];
    const { data: products } = await supabase.from('products').select('id, name').in('id', productIds);
    var productMap = {};
    if (products) products.forEach(function(p) { productMap[p.id] = p.name; });
    const result = (reviews || []).map(function(r) { return Object.assign({}, r, { product_name: productMap[r.product_id] || '' }); });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/reviews/:id/status', adminMiddleware, async (req, res) => {
  try {
    const { status } = req.body;
    if (!status) return res.status(400).json({ error: 'Status is required' });
    await supabase.from('reviews').update({ status }).eq('id', req.params.id);
    const { data: review } = await supabase.from('reviews').select('*').eq('id', req.params.id).maybeSingle();
    if (review) {
      await syncProductReviewStats(review.product_id);
      invalidateProductCaches();
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/reviews/:id', adminMiddleware, async (req, res) => {
  try {
    const { data: review } = await supabase.from('reviews').select('*').eq('id', req.params.id).maybeSingle();
    await supabase.from('reviews').delete().eq('id', req.params.id);
    if (review) {
      await syncProductReviewStats(review.product_id);
      invalidateProductCaches();
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Make app accessible to api/index.js for Vercel deployment
module.exports = app;

// ========== COUPONS ==========
app.get('/api/coupons', adminMiddleware, async (req, res) => {
  try {
    const { data: coupons, error } = await supabase.from('coupons').select('*').order('id', { ascending: false });
    if (error) throw error;
    res.json(coupons || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/coupons', adminMiddleware, async (req, res) => {
  try {
    const { code, description, discount_type, discount_value, min_order_amount, max_discount_amount, max_uses, expires_at } = req.body;
    if (!code || !discount_value) return res.status(400).json({ error: 'Code and discount value are required' });
    const { data, error } = await supabase.from('coupons').insert({
      code: code.toUpperCase(), description: description || '',
      discount_type: discount_type || 'percentage', discount_value,
      min_order_amount: min_order_amount || 0,
      max_discount_amount: max_discount_amount || 0,
      max_uses: max_uses || 100, expires_at: expires_at || null,
      is_active: true
    }).select();
    if (error) throw error;
    res.json(data && data[0] ? data[0] : { success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/coupons/:id', adminMiddleware, async (req, res) => {
  try {
    const { code, description, discount_type, discount_value, min_order_amount, max_discount_amount, max_uses, is_active, expires_at } = req.body;
    const { error } = await supabase.from('coupons').update({
      code, description, discount_type, discount_value,
      min_order_amount, max_discount_amount, max_uses,
      is_active: is_active || false, expires_at
    }).eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/coupons/:id', adminMiddleware, async (req, res) => {
  try {
    const { error } = await supabase.from('coupons').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/coupons/validate', async (req, res) => {
  try {
    const { code, order_total } = req.body;
    if (!code) return res.status(400).json({ error: 'Coupon code is required' });
    const { data: coupon } = await supabase.from('coupons').select('*').eq('code', code.toUpperCase()).eq('is_active', 1).maybeSingle();
    if (!coupon) return res.status(404).json({ error: 'Invalid coupon code' });
    if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) {
      return res.status(400).json({ error: 'Coupon has expired' });
    }
    if (coupon.max_uses > 0 && coupon.used_count >= coupon.max_uses) {
      return res.status(400).json({ error: 'Coupon usage limit reached' });
    }
    const total = parseFloat((order_total || '0').replace(/[^0-9.]/g, ''));
    if (total < coupon.min_order_amount) {
      return res.status(400).json({ error: 'Minimum order amount is ' + coupon.min_order_amount });
    }
    let discount = 0;
    if (coupon.discount_type === 'percentage') {
      discount = total * (coupon.discount_value / 100);
      if (coupon.max_discount_amount > 0 && discount > coupon.max_discount_amount) {
        discount = coupon.max_discount_amount;
      }
    } else {
      discount = Math.min(coupon.discount_value, total);
    }
    res.json({ valid: true, discount, coupon: coupon.code });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== SUBSCRIBERS ==========
app.post('/api/subscribe', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email is required' });
    const { data: existing } = await supabase.from('subscribers').select('id').eq('email', email).maybeSingle();
    if (existing) return res.json({ success: true, message: 'Already subscribed' });
    const { error } = await supabase.from('subscribers').insert({ email });
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/subscribers', adminMiddleware, async (req, res) => {
  try {
    const { data: subs, error } = await supabase.from('subscribers').select('*').order('subscribed_at', { ascending: false });
    if (error) throw error;
    res.json(subs || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/subscribers/:id', adminMiddleware, async (req, res) => {
  try {
    const { error } = await supabase.from('subscribers').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== CART API ==========
app.get('/api/cart', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    let query = from('user_cart').select('*').order('created_at', { ascending: false });
    const user = getCurrentUserFromRequest(req);
    if (user) {
      query = query.eq('user_id', user.id);
    } else {
      query = query.eq('session_id', sessionId);
    }
    const { data: items, error } = await query;
    if (error) throw error;
    const mapped = [];
    for (const item of items || []) {
      let product = item.products || {};
      if (!product || !product.id) {
        const { data: found } = await supabase.from('products')
          .select('id,name,price,compare_price,image_url,image,category,stock,stock_count,status')
          .eq('id', item.product_id)
          .maybeSingle();
        product = found || {};
      }
      mapped.push({ id: item.id, product_id: item.product_id, quantity: item.quantity, size: item.size || '', color: item.color || '', product: product });
    }
    res.json(mapped);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function getCurrentUserFromRequest(req) {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    try {
      const token = header.split(' ')[1];
      const decoded = jwt.verify(token, JWT_SECRET);
      if (decoded.role === 'user' && decoded.id) return decoded;
    } catch {}
  }
  return null;
}

app.post('/api/cart', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { product_id, quantity, size, color } = req.body;
    if (!product_id) return res.status(400).json({ error: 'Product ID required' });
    const user = getCurrentUserFromRequest(req);
    const ownerField = user ? { user_id: user.id } : { session_id: sessionId };
    const { data: existing } = await from('user_cart')
      .select('id, quantity')
      .match(Object.assign({ product_id, size: size || '', color: color || '' }, ownerField))
      .maybeSingle();
    if (existing) {
      const { error } = await from('user_cart')
        .update({ quantity: existing.quantity + (quantity || 1) })
        .eq('id', existing.id);
      if (error) throw error;
    } else {
      const { error } = await from('user_cart').insert(
        Object.assign({ product_id, quantity: quantity || 1, size: size || '', color: color || '' }, ownerField)
      );
      if (error) throw error;
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/cart/:id', async (req, res) => {
  try {
    const { quantity } = req.body;
    if (quantity === undefined || quantity < 0) return res.status(400).json({ error: 'Valid quantity required' });
    if (quantity === 0) {
      const { error } = await from('user_cart').delete().eq('id', req.params.id);
      if (error) throw error;
    } else {
      const { error } = await from('user_cart').update({ quantity }).eq('id', req.params.id);
      if (error) throw error;
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/cart/:id', async (req, res) => {
  try {
    const { error } = await from('user_cart').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== CUSTOMERS ==========
app.get('/api/customers', adminMiddleware, async (req, res) => {
  try {
    const { data: customers, error } = await supabase.from('customers').select('*').order('total_orders', { ascending: false });
    if (error) throw error;
    res.json(customers || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/customers/:phone/orders', async (req, res) => {
  try {
    const { data: orders, error } = await from('orders').select('*').eq('customer_phone', req.params.phone).order('created_at', { ascending: false });
    if (error) throw error;
    for (const order of orders || []) {
      const { data: items } = await from('order_items').select('*').eq('order_id', order.id);
      order.items = items || [];
      const { data: tracking } = await from('order_tracking').select('*').eq('order_id', order.id).order('created_at');
      order.tracking = tracking || [];
      delete order.tracking_token;
      delete order.idempotency_key;
    }
    res.json(orders || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== SEARCH HISTORY & TRENDING ==========
app.post('/api/search-history', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { query } = req.body;
    if (!query || !query.trim()) return res.json({ success: true });
    const q = query.trim().toLowerCase();
    await supabase.from('search_history').insert({ session_id: sessionId, query: q });

    const { data: existingTS } = await supabase.from('trending_searches').select('id, count').eq('query', q).maybeSingle();
    if (existingTS) {
      await supabase.from('trending_searches').update({ count: (existingTS.count || 0) + 1, last_searched: new Date().toISOString() }).eq('id', existingTS.id);
    } else {
      await supabase.from('trending_searches').insert({ query: q, count: 1, last_searched: new Date().toISOString() });
    }

    const { data: allHistory } = await supabase.from('search_history').select('id').eq('session_id', sessionId).order('created_at', { ascending: false });
    if (allHistory && allHistory.length > 20) {
      const toDelete = allHistory.slice(20).map(function(h) { return h.id; });
      await supabase.from('search_history').delete().in('id', toDelete);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/search-history', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { data: history, error } = await supabase.from('search_history').select('query').eq('session_id', sessionId).order('created_at', { ascending: false }).limit(10);
    if (error) throw error;
    res.json((history || []).map(function(h) { return h.query; }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/search-history', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { query } = req.body;
    if (query) {
      await supabase.from('search_history').delete().eq('session_id', sessionId).eq('query', query);
    } else {
      await supabase.from('search_history').delete().eq('session_id', sessionId);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/trending-searches', async (req, res) => {
  try {
    const { data: trending, error } = await supabase.from('trending_searches').select('query, count').order('count', { ascending: false }).limit(10);
    if (error) throw error;
    res.json(trending || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/products/search/fuzzy', async (req, res) => {
  try {
    const q = (req.query.q || '').trim().toLowerCase();
    if (!q || q.length < 2) return res.json([]);
    const { data: products, error } = await supabase
      .from('products')
      .select('id, name, price, image_url, category, stock')
      .eq('status', 'active')
      .or('name.ilike.%' + q + '%,name.ilike.%' + q.slice(0, -1) + '%,description.ilike.%' + q + '%,category.ilike.%' + q + '%')
      .order('sold_count', { ascending: false })
      .limit(10);
    if (error) throw error;
    res.json(products || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== FLASH SALES ==========
async function getActiveFlashSales() {
  return cachedValue(flashSalesCache, 'active', FLASH_SALES_CACHE_TTL_MS, async function() {
    const now = new Date().toISOString();
    const { data: sales, error } = await supabase
      .from('flash_sales')
      .select('*')
      .eq('is_active', 1)
      .lte('start_time', now)
      .gte('end_time', now)
      .order('end_time');
    if (error) throw error;

    const saleIds = (sales || []).map(function(sale) { return sale.id; }).filter(Boolean);
    let flashProducts = [];
    if (saleIds.length) {
      const { data: rows } = await supabase.from('flash_sale_products').select('*').in('flash_sale_id', saleIds);
      flashProducts = rows || [];
    }

    const productIds = [...new Set(flashProducts.map(function(fp) { return fp.product_id; }).filter(Boolean))].map(String);
    let products = [];
    if (productIds.length) {
      const { data: rows } = await supabase.from('products').select('name, price, image_url, stock').in('id', productIds);
      products = rows || [];
    }
    const productMap = new Map(products.map(function(product) { return [String(product.id), product]; }));

    const result = [];
    for (const sale of sales || []) {
      const saleProducts = flashProducts.filter(function(fp) { return String(fp.flash_sale_id) === String(sale.id); });
      for (const fp of saleProducts) {
        const product = productMap.get(String(fp.product_id));
        if (product) {
          result.push({
            ...sale,
            product_id: fp.product_id,
            sale_price: fp.sale_price,
            max_quantity: fp.max_quantity,
            sold_count: fp.sold_count,
            product_name: product.name,
            original_price: product.price,
            image: product.image_url,
            stock_count: product.stock
          });
        }
      }
    }
    return result;
  }, Array.isArray);
}

app.get('/api/flash-sales/active', async (req, res) => {
  try {
    res.json(await getActiveFlashSales());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/flash-sales', adminMiddleware, async (req, res) => {
  try {
    const { data: sales, error } = await supabase.from('flash_sales').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    for (const sale of sales || []) {
      const { data: products } = await supabase.from('flash_sale_products').select('*').eq('flash_sale_id', sale.id);
      const withNames = [];
      for (const fp of products || []) {
        const { data: prod } = await supabase.from('products').select('name, price, image_url').eq('id', fp.product_id).maybeSingle();
        withNames.push(Object.assign({}, fp, { product_name: (prod && prod.name) || '', original_price: (prod && prod.price) || '', image: (prod && prod.image_url) || '' }));
      }
      sale.products = withNames;
    }
    res.json(sales || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/flash-sales', adminMiddleware, async (req, res) => {
  try {
    const { title, description, start_time, end_time, discount_type, discount_value, product_ids } = req.body;
    if (!title || !start_time || !end_time) return res.status(400).json({ error: 'Title, start and end time required' });
    const { data: saleData, error } = await supabase.from('flash_sales').insert({
      title, description: description || '', start_time, end_time,
      discount_type: discount_type || 'percentage', discount_value: discount_value || 0
    }).select();
    if (error) throw error;
    const sale = saleData[0];
    if (product_ids && product_ids.length) {
      for (const pid of product_ids) {
        const { data: p } = await supabase.from('products').select('price').eq('id', pid).maybeSingle();
        if (p) {
          const origPrice = parseFloat(String(p.price).replace(/[^0-9.]/g, ''));
          let salePrice = origPrice;
          if (discount_type === 'percentage') salePrice = origPrice * (1 - discount_value / 100);
          else salePrice = Math.max(0, origPrice - discount_value);
          await supabase.from('flash_sale_products').insert({
            flash_sale_id: sale.id, product_id: pid, sale_price: 'Rs. ' + salePrice.toFixed(0)
          });
        }
      }
    }
    invalidateProductCaches();
    res.json(sale);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/flash-sales/:id', adminMiddleware, async (req, res) => {
  try {
    const { title, description, start_time, end_time, discount_type, discount_value, is_active } = req.body;
    const { error } = await supabase.from('flash_sales').update({
      title, description, start_time, end_time, discount_type, discount_value,
      is_active: is_active || false
    }).eq('id', req.params.id);
    if (error) throw error;
    invalidateProductCaches();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/flash-sales/:id', adminMiddleware, async (req, res) => {
  try {
    await supabase.from('flash_sale_products').delete().eq('flash_sale_id', req.params.id);
    const { error } = await supabase.from('flash_sales').delete().eq('id', req.params.id);
    if (error) throw error;
    invalidateProductCaches();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== NOTIFICATIONS ==========
app.get('/api/notifications', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { data: notifs, error } = await supabase.from('notifications').select('*').eq('session_id', sessionId).order('created_at', { ascending: false }).limit(50);
    if (error) throw error;
    res.json(notifs || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { type, title, message, link } = req.body;
    if (!title || !message) return res.status(400).json({ error: 'Title and message required' });
    const { error } = await supabase.from('notifications').insert({
      session_id: sessionId, type: type || 'order', title, message, link: link || ''
    });
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/read-all', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { error } = await supabase.from('notifications').update({ is_read: 1 }).eq('session_id', sessionId);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/notifications/:id/read', async (req, res) => {
  try {
    const { error } = await supabase.from('notifications').update({ is_read: 1 }).eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/notifications/:id', async (req, res) => {
  try {
    const { error } = await supabase.from('notifications').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== PUSH NOTIFICATIONS ==========
// Called by the mobile app (native.js) after it receives an FCM token.
app.post('/api/push/register', async (req, res) => {
  try {
    const body = req.body || {};
    const token = String(body.token || '').trim();
    if (!token) return res.status(400).json({ error: 'Missing device token.' });

    const role = String(body.role || 'customer').toLowerCase() === 'admin' ? 'admin' : 'customer';
    const adminRequest = isAdminRequest(req);
    if (role === 'admin' && !adminRequest) {
      return res.status(403).json({ error: 'Admin login required.' });
    }

    let userId = '';
    const header = req.headers.authorization;
    if (!adminRequest && header && header.startsWith('Bearer ')) {
      try {
        const user = jwt.verify(header.split(' ')[1], JWT_SECRET);
        if (user && user.role !== 'admin' && user.id) userId = String(user.id);
      } catch (e) {}
    }

    await push.saveToken({
      token: token,
      platform: body.platform,
      role: role,
      userId: userId,
      phone: role === 'admin' ? '' : body.phone,
      sessionId: body.sessionId || req.headers['x-session-id'] || ''
    });
    res.json({ success: true, configured: push.isConfigured() });
  } catch (err) {
    console.error('Push register failed:', err.message);
    res.status(500).json({ error: 'Could not save this device for notifications.' });
  }
});

app.post('/api/push/unregister', async (req, res) => {
  try {
    await push.removeToken((req.body && req.body.token) || '');
    res.json({ success: true });
  } catch (err) {
    console.error('Push unregister failed:', err.message);
    res.status(500).json({ error: 'Could not remove this device.' });
  }
});

// ========== DELIVERY LOCATIONS ==========
app.get('/api/delivery-locations', async (req, res) => {
  try {
    res.json(await deliveryLocations.listActive());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/delivery-locations', adminMiddleware, async (req, res) => {
  try {
    res.json(await deliveryLocations.listAll());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/delivery-locations', adminMiddleware, async (req, res) => {
  try {
    const label = String(req.body.label || '').trim();
    const address = String(req.body.address || '').trim();
    if (!label || !address) return res.status(400).json({ error: 'Place name and address are required.' });
    const sortOrder = Number(req.body.sort_order);
    const deliveryFee = payment.toNumber(req.body.delivery_fee);
    if (deliveryFee !== null && deliveryFee < 0) return res.status(400).json({ error: 'Delivery fee cannot be negative.' });
    const payload = {
      label,
      address,
      delivery_fee: deliveryFee === null ? 0 : deliveryFee,
      is_active: req.body.is_active === false || req.body.is_active === 0 || req.body.is_active === '0' ? 0 : 1,
      sort_order: Number.isFinite(sortOrder) ? sortOrder : 0,
      updated_at: new Date().toISOString()
    };
    const { data, error } = await from('delivery_locations').insert(payload).select().single();
    if (error) throw error;
    const cleanup = await deliveryLocations.cleanupUnmatchedAddresses();
    res.status(201).json({ ...data, cleanup });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/delivery-locations/:id', adminMiddleware, async (req, res) => {
  try {
    const label = String(req.body.label || '').trim();
    const address = String(req.body.address || '').trim();
    if (!label || !address) return res.status(400).json({ error: 'Place name and address are required.' });
    const sortOrder = Number(req.body.sort_order);
    const deliveryFee = payment.toNumber(req.body.delivery_fee);
    if (deliveryFee !== null && deliveryFee < 0) return res.status(400).json({ error: 'Delivery fee cannot be negative.' });
    const payload = {
      label,
      address,
      delivery_fee: deliveryFee === null ? 0 : deliveryFee,
      is_active: req.body.is_active === false || req.body.is_active === 0 || req.body.is_active === '0' ? 0 : 1,
      sort_order: Number.isFinite(sortOrder) ? sortOrder : 0,
      updated_at: new Date().toISOString()
    };
    const { data, error } = await from('delivery_locations')
      .update(payload)
      .eq('id', req.params.id)
      .select()
      .single();
    if (error) throw error;
    const cleanup = await deliveryLocations.cleanupUnmatchedAddresses();
    res.json({ ...data, cleanup });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/delivery-locations/:id', adminMiddleware, async (req, res) => {
  try {
    const { error } = await from('delivery_locations').delete().eq('id', req.params.id);
    if (error) throw error;
    const cleanup = await deliveryLocations.cleanupUnmatchedAddresses();
    res.json({ success: true, cleanup });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== SAVED ADDRESSES ==========
app.get('/api/addresses', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { data: addresses, error } = await supabase.from('saved_addresses').select('*').eq('session_id', sessionId).order('is_default', { ascending: false }).order('created_at', { ascending: false });
    if (error) throw error;
    const active = await deliveryLocations.listActive();
    const activeIds = new Set(active.map(function (row) { return String(row.id); }));
    res.json((addresses || []).filter(function (row) {
      return row.delivery_location_id && activeIds.has(String(row.delivery_location_id));
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/addresses', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { label, full_name, phone, city, state, instructions, latitude, longitude, location_accuracy, zip_code, country, is_default, delivery_location_id, address_details, ward, tole, landmark } = req.body;
    const location = await deliveryLocations.getActiveById(delivery_location_id);
    if (!location) return res.status(400).json({ error: 'Please select a delivery address from the list.' });
    const address = deliveryLocations.composeAddress(location, { address_details, ward, tole, landmark });
    if (!full_name || !phone) return res.status(400).json({ error: 'Name and phone required' });
    const isDefault = is_default ? 1 : 0;
    if (isDefault) {
      await supabase.from('saved_addresses').update({ is_default: 0 }).eq('session_id', sessionId);
    }
    const { error } = await supabase.from('saved_addresses').insert({
      session_id: sessionId, label: label || 'Home', full_name, phone, address,
      city: city || '', state: state || '', instructions: instructions || '',
      latitude: parseCoordinate(latitude, -90, 90),
      longitude: parseCoordinate(longitude, -180, 180),
      location_accuracy: parseCoordinate(location_accuracy, 0, 1000000),
      zip_code: zip_code || '',
      country: country || 'Nepal', is_default: isDefault,
      delivery_location_id: location.id
    });
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/addresses/:id', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { label, full_name, phone, city, state, instructions, latitude, longitude, location_accuracy, zip_code, country, is_default, delivery_location_id, address_details, ward, tole, landmark } = req.body;
    const location = await deliveryLocations.getActiveById(delivery_location_id);
    if (!location) return res.status(400).json({ error: 'Please select a delivery address from the list.' });
    const address = deliveryLocations.composeAddress(location, { address_details, ward, tole, landmark });
    const isDefault = is_default ? 1 : 0;
    if (isDefault) {
      await supabase.from('saved_addresses').update({ is_default: 0 }).eq('session_id', sessionId);
    }
    const { error } = await supabase.from('saved_addresses').update({
      label, full_name, phone, address, city, state, instructions: instructions || '',
      latitude: parseCoordinate(latitude, -90, 90),
      longitude: parseCoordinate(longitude, -180, 180),
      location_accuracy: parseCoordinate(location_accuracy, 0, 1000000),
      zip_code, country, is_default: isDefault,
      delivery_location_id: location.id
    }).eq('id', req.params.id).eq('session_id', sessionId);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/addresses/:id', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { error } = await supabase.from('saved_addresses').delete().eq('id', req.params.id).eq('session_id', sessionId);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== ORDER HISTORY & REORDER ==========
app.get('/api/orders/by-phone/:phone', async (req, res) => {
  try {
    const { data: orders, error } = await from('orders').select('*').eq('customer_phone', req.params.phone).order('created_at', { ascending: false });
    if (error) throw error;
    for (const order of orders || []) {
      const { data: items } = await from('order_items').select('*').eq('order_id', order.id);
      order.items = items || [];
      const { data: tracking } = await from('order_tracking').select('*').eq('order_id', order.id).order('created_at');
      order.tracking = tracking || [];
      delete order.tracking_token;
      delete order.idempotency_key;
    }
    res.json(orders || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/orders/reorder/:id', async (req, res) => {
  try {
    const { data: order, error } = await from('orders').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const { data: items } = await from('order_items').select('*').eq('order_id', req.params.id);
    res.json({ items: items || [], order });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== PRODUCT VIEWS ==========
app.post('/api/product-views', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { product_id } = req.body;
    if (!product_id) return res.json({ success: true });
    const { error } = await supabase.from('product_views').insert({ session_id: sessionId, product_id });
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/products/recommended', async (req, res) => {
  try {
    const sessionId = getSessionId(req);
    const { data: viewed } = await supabase
      .from('product_views')
      .select('product_id')
      .eq('session_id', sessionId)
      .order('viewed_at', { ascending: false })
      .limit(3);
    if (!viewed || !viewed.length) {
      const { data: trending } = await supabase.from('products').select('*').eq('status', 'active').order('sold_count', { ascending: false }).limit(8);
      return res.json(trending || []);
    }
    const viewedProductIds = viewed.map(function(v) { return v.product_id; });
    const { data: viewedProducts } = await supabase.from('products').select('category').in('id', viewedProductIds).eq('status', 'active');
    const categories = [...new Set((viewedProducts || []).map(function(p) { return p.category; }).filter(Boolean))];
    const seenIds = new Set();
    const recs = [];
    for (const cat of categories) {
      const { data: catProducts } = await supabase
        .from('products')
        .select('*')
        .eq('category', cat)
        .eq('status', 'active')
        .order('review_count', { ascending: false })
        .order('sold_count', { ascending: false })
        .limit(8);
      for (const p of catProducts || []) {
        if (!seenIds.has(p.id)) {
          seenIds.add(p.id);
          recs.push(p);
        }
      }
    }
    if (recs.length < 8) {
      const remaining = 8 - recs.length;
      const { data: fill } = await supabase
        .from('products')
        .select('*')
        .eq('status', 'active')
        .order('sold_count', { ascending: false })
        .limit(remaining + 10);
      for (const p of fill || []) {
        if (!seenIds.has(p.id)) {
          seenIds.add(p.id);
          recs.push(p);
        }
        if (recs.length >= 8) break;
      }
    }
    res.json(recs.slice(0, 8));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/products/also-bought/:id', async (req, res) => {
  try {
    const { data: orderItems } = await from('order_items').select('order_id').eq('product_id', req.params.id);
    let alsoBought = [];
    if (orderItems && orderItems.length) {
      const orderIds = orderItems.map(function(o) { return o.order_id; });
      const { data: otherItems } = await supabase
        .from('order_items')
        .select('product_id')
        .in('order_id', orderIds)
        .neq('product_id', req.params.id);
      if (otherItems && otherItems.length) {
        const productIds = [...new Set(otherItems.map(function(i) { return i.product_id; }))];
        const { data: products } = await supabase
          .from('products')
          .select('*')
          .in('id', productIds)
          .eq('status', 'active')
          .order('sold_count', { ascending: false })
          .limit(6);
        alsoBought = products || [];
      }
    }
    if (!alsoBought.length) {
      const { data: prod } = await supabase.from('products').select('category').eq('id', req.params.id).maybeSingle();
      if (prod) {
        const { data: related } = await supabase
          .from('products')
          .select('*')
          .eq('category', prod.category)
          .neq('id', req.params.id)
          .eq('status', 'active')
          .order('sold_count', { ascending: false })
          .limit(6);
        return res.json(related || []);
      }
    }
    res.json(alsoBought);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== SIZE CHART ==========
app.get('/api/size-chart/:category', async (req, res) => {
  try {
    const { data: sizes, error } = await supabase.from('size_chart').select('*').eq('category', req.params.category);
    if (error) throw error;
    res.json(sizes || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/size-chart', adminMiddleware, async (req, res) => {
  try {
    const { category, size, measurements } = req.body;
    if (!category || !size) return res.status(400).json({ error: 'Category and size required' });
    const { data: existing } = await supabase.from('size_chart').select('id').eq('category', category).eq('size', size).maybeSingle();
    if (existing) {
      await supabase.from('size_chart').update({ measurements: JSON.stringify(measurements) }).eq('id', existing.id);
    } else {
      await supabase.from('size_chart').insert({ category, size, measurements: JSON.stringify(measurements) });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/size-chart/:id', adminMiddleware, async (req, res) => {
  try {
    const { error } = await supabase.from('size_chart').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== SETTINGS ==========
app.get('/api/settings', adminMiddleware, async (req, res) => {
  try {
    const { data: setting } = await supabase.from('settings').select('*').eq('id', 1).maybeSingle();
    res.json(setting || { admin_password: 'admin123' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/settings', adminMiddleware, async (req, res) => {
  try {
    const { admin_password, store_name, store_tagline, currency, free_shipping_threshold, shipping_fee, whatsapp_number, store_email, smtp_host, smtp_port, smtp_user, smtp_pass, notify_email, notify_whatsapp, whatsapp_api_token, whatsapp_phone_id } = req.body;
    if (admin_password && admin_password.length < 4) {
      return res.status(400).json({ error: 'Password must be at least 4 characters' });
    }
    const payload = {
      admin_password: admin_password || 'admin123',
      store_name: store_name || 'Aryal Store',
      store_tagline: store_tagline || '',
      currency: currency || 'Rs. ',
      free_shipping_threshold: parseFloat(free_shipping_threshold) || 2000,
      shipping_fee: parseFloat(shipping_fee) || 100,
      whatsapp_number: whatsapp_number || '',
      store_email: store_email || '',
      smtp_host: smtp_host || '',
      smtp_port: parseInt(smtp_port) || 587,
      smtp_user: smtp_user || '',
      smtp_pass: smtp_pass || '',
      notify_email: notify_email ? 1 : 0,
      notify_whatsapp: notify_whatsapp ? 1 : 0,
      whatsapp_api_token: whatsapp_api_token || '',
      whatsapp_phone_id: whatsapp_phone_id || ''
    };
    const { error } = await supabaseUpdate('settings', 1, payload);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== ANALYTICS ==========
app.post('/api/analytics', async (req, res) => {
  try {
    const { page_url, page_title, session_id, event_type, product_id } = req.body;
    const { error } = await supabase.from('site_analytics').insert({
      page_url: page_url || '', page_title: page_title || '',
      session_id: session_id || '', event_type: event_type || 'pageview',
      product_id: product_id || 0
    });
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/analytics/summary', adminMiddleware, async (req, res) => {
  try {
    const todayStr = new Date().toISOString().split('T')[0];

    // Run every independent query at once. Sequentially awaiting them added a
    // full network round-trip per query, which made the admin dashboard slow.
    const [
      { count: totalViews },
      { count: todayViews },
      { count: totalOrders },
      { count: todayOrders },
      { data: allOrders },
      { count: totalProducts },
      { count: totalCustomers },
      { count: totalSubscribers },
      { count: totalMessages },
      { data: topProducts },
      { data: recentOrders },
      { data: lowStock },
      { data: allOrderItems },
      { data: allProducts }
    ] = await Promise.all([
      supabase.from('site_analytics').select('*', { count: 'exact', head: true }),
      supabase.from('site_analytics').select('*', { count: 'exact', head: true }).gte('created_at', todayStr),
      from('orders').select('*', { count: 'exact', head: true }),
      from('orders').select('*', { count: 'exact', head: true }).gte('created_at', todayStr),
      from('orders').select('total_amount, status, created_at'),
      supabase.from('products').select('*', { count: 'exact', head: true }).eq('status', 'active'),
      supabase.from('customers').select('*', { count: 'exact', head: true }),
      supabase.from('subscribers').select('*', { count: 'exact', head: true }),
      supabase.from('messages').select('*', { count: 'exact', head: true }),
      supabase.from('products').select('id, name, sold_count, price, review_count').eq('status', 'active').order('sold_count', { ascending: false }).limit(10),
      from('orders').select('id, order_code, customer_name, total_amount, status, created_at').order('created_at', { ascending: false }).limit(5),
      supabase.from('products').select('id, name, stock').eq('status', 'active').lt('stock', 10).order('stock').limit(10),
      from('order_items').select('order_id, product_id, quantity, unit_price'),
      supabase.from('products').select('id, category, cost_price')
    ]);

    const orderList = allOrders || [];
    const nonCancelled = orderList.filter(function(o) { return o.status !== 'cancelled' && o.status !== 'CANCELLED' && o.status !== 'REFUNDED' && o.status !== 'REFUND_PENDING'; });
    const nonCancelledOrderIds = new Set(nonCancelled.map(function(o) { return String(o.id); }));
    const totalRevenue = nonCancelled.reduce(function(sum, o) {
      return sum + (parseFloat(String(o.total_amount || '0').replace(/[^0-9.]/g, '')) || 0);
    }, 0);
    const todayOrdersList = nonCancelled.filter(function(o) {
      return new Date(o.created_at).toISOString().split('T')[0] === todayStr;
    });
    const todayRevenue = todayOrdersList.reduce(function(sum, o) {
      return sum + (parseFloat(String(o.total_amount || '0').replace(/[^0-9.]/g, '')) || 0);
    }, 0);

    const statusCounts = {};
    for (const o of orderList) {
      statusCounts[o.status] = (statusCounts[o.status] || 0) + 1;
    }
    const ordersByStatus = Object.entries(statusCounts).map(function(e) { return { status: e[0], count: e[1] }; });

    const lowStockCount = (lowStock || []).length;

    const prodCategory = {};
    const prodCost = {};
    if (allProducts) allProducts.forEach(function(p) {
      prodCategory[p.id] = p.category;
      prodCost[String(p.id)] = parseFloat(String(p.cost_price || '0').replace(/[^0-9.]/g, '')) || 0;
    });
    let productRevenue = 0;
    let totalCost = 0;
    for (const oi of allOrderItems || []) {
      if (!nonCancelledOrderIds.has(String(oi.order_id))) continue;
      const qty = Number(oi.quantity) || 0;
      const unitPrice = parseFloat(String(oi.unit_price || '0').replace(/[^0-9.]/g, '')) || 0;
      productRevenue += unitPrice * qty;
      totalCost += (prodCost[String(oi.product_id)] || 0) * qty;
    }
    const grossProfit = productRevenue - totalCost;
    const grossMargin = productRevenue > 0 ? (grossProfit / productRevenue) * 100 : 0;
    const catStats = {};
    for (const oi of allOrderItems || []) {
      const cat = prodCategory[oi.product_id] || 'unknown';
      if (!catStats[cat]) catStats[cat] = { total_sold: 0, revenue: 0 };
      catStats[cat].total_sold += oi.quantity || 0;
      catStats[cat].revenue += (parseFloat(String(oi.unit_price || '0').replace(/[^0-9.]/g, '')) || 0) * (oi.quantity || 0);
    }
    const salesByCategory = Object.entries(catStats).map(function(e) {
      return { category: e[0], total_sold: e[1].total_sold, revenue: e[1].revenue };
    }).sort(function(a, b) { return b.revenue - a.revenue; });

    const monthMap = {};
    for (const o of nonCancelled) {
      const d = new Date(o.created_at);
      const month = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
      if (!monthMap[month]) monthMap[month] = { orders: 0, revenue: 0 };
      monthMap[month].orders++;
      monthMap[month].revenue += (parseFloat(String(o.total_amount || '0').replace(/[^0-9.]/g, '')) || 0);
    }
    const monthlySales = Object.entries(monthMap).map(function(e) {
      return { month: e[0], orders: e[1].orders, revenue: e[1].revenue };
    }).sort(function(a, b) { return b.month.localeCompare(a.month); }).slice(0, 12);

    res.json({
      totalViews: totalViews || 0,
      todayViews: todayViews || 0,
      totalOrders: totalOrders || 0,
      todayOrders: todayOrders || 0,
      totalRevenue,
      todayRevenue,
      productRevenue,
      totalCost,
      grossProfit,
      grossMargin,
      totalProducts: totalProducts || 0,
      totalCustomers: totalCustomers || 0,
      totalSubscribers: totalSubscribers || 0,
      totalMessages: totalMessages || 0,
      ordersByStatus,
      topProducts: topProducts || [],
      recentOrders: recentOrders || [],
      lowStock: lowStock || [],
      salesByCategory,
      monthlySales,
      lowStockCount
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== ORDER REORDER ==========
app.post('/api/orders/:id/reorder', async (req, res) => {
  try {
    const order = await getOrderRow(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const deliveryLocation = await deliveryLocations.getActiveById(order.delivery_location_id);
    if (!deliveryLocation) {
      return res.status(400).json({ error: 'This order\'s delivery address is no longer available. Please place a new order and select a current delivery address.' });
    }
    const { data: items } = await from('order_items').select('*').eq('order_id', order.id);
    if (!items || !items.length) return res.status(400).json({ error: 'This order has no items to reorder.' });
    const result = await createOrderFromRequest({
      customer_name: order.customer_name,
      customer_phone: order.customer_phone,
      customer_email: order.customer_email,
      customer_address: order.customer_address,
      delivery_location_id: order.delivery_location_id,
      delivery_fee: deliveryLocation.delivery_fee,
      customer_city: order.customer_city,
      customer_state: order.customer_state,
      customer_landmark: order.customer_landmark,
      customer_latitude: order.customer_latitude,
      customer_longitude: order.customer_longitude,
      customer_location_accuracy: order.customer_location_accuracy,
      delivery_instructions: order.delivery_instructions || '',
      notes: 'Reorder from order ' + (order.order_code || order.id),
      items: items.map(function (i) {
        return { product_id: i.product_id, quantity: i.quantity, size: i.size, color: i.color, image_url: i.image_url || '' };
      }),
      shipping_method: order.shipping_method,
      payment_method: order.payment_method
    });
    res.json({
      success: true,
      order_id: result.order.id,
      order_code: result.order.order_code,
      tracking_token: result.order.tracking_token
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== INVENTORY ==========
app.get('/api/inventory/alerts', adminMiddleware, async (req, res) => {
  try {
    const { data: allActive } = await supabase.from('products').select('*').eq('status', 'active').order('name');
    const critical = (allActive || []).filter(function(p) { return p.stock <= 0; });
    const low = (allActive || []).filter(function(p) { return p.stock > 0 && p.stock < 20; }).sort(function(a, b) { return a.stock - b.stock; });
    const normal = (allActive || []).filter(function(p) { return p.stock >= 20; });
    res.json({ critical, low, normal });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/products/:id/stock', adminMiddleware, async (req, res) => {
  try {
    const { stock_count, stock } = req.body;
    const val = stock ?? stock_count;
    if (val === undefined || val < 0) return res.status(400).json({ error: 'Valid stock count required' });
    await supabase.from('products').update({ stock: val }).eq('id', req.params.id);
    if (val === 0) {
      await supabase.from('products').update({ status: 'out_of_stock' }).eq('id', req.params.id);
    } else if (val > 0) {
      const { data: p } = await supabase.from('products').select('status').eq('id', req.params.id).maybeSingle();
      if (p && p.status === 'out_of_stock') {
        await supabase.from('products').update({ status: 'active' }).eq('id', req.params.id);
      }
    }
    invalidateProductCaches();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/inventory/bulk-update', adminMiddleware, async (req, res) => {
  try {
    const { updates } = req.body;
    if (!updates || !updates.length) return res.status(400).json({ error: 'No updates provided' });
    for (const u of updates) {
      await supabase.from('products').update({ stock: u.stock_count ?? u.stock }).eq('id', u.product_id);
    }
    invalidateProductCaches();
    res.json({ success: true, updated: updates.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== DATA MANAGEMENT ==========
app.post('/api/data/export', adminMiddleware, async (req, res) => {
  try {
    const { data: hero } = await supabase.from('hero').select('*').eq('id', 1).maybeSingle();
    const { data: about } = await supabase.from('about').select('*').eq('id', 1).maybeSingle();
    const { data: products } = await supabase.from('products').select('*').order('id');
    const { data: categories } = await supabase.from('categories').select('*').order('id');
    const { data: testimonials } = await supabase.from('testimonials').select('*').order('id');
    const { data: contact } = await supabase.from('contact').select('*').eq('id', 1).maybeSingle();
    const { data: settings } = await supabase.from('settings').select('*').eq('id', 1).maybeSingle();
    const { data: messages } = await supabase.from('messages').select('*').order('id', { ascending: false });
    const { data: orders } = await from('orders').select('*').order('created_at', { ascending: false });
    const { data: coupons } = await supabase.from('coupons').select('*').order('id', { ascending: false });
    const { data: customers } = await supabase.from('customers').select('*').order('id', { ascending: false });
    const { data: subscribers } = await supabase.from('subscribers').select('*').order('id', { ascending: false });

    res.json({
      hero, about, products: products || [], categories: categories || [],
      testimonials: testimonials || [], contact, settings,
      messages: messages || [], orders: orders || [],
      coupons: coupons || [], customers: customers || [],
      subscribers: subscribers || []
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete every row in a table. Hosted tables use a uuid primary key, so
// `id >= 0` is not a valid comparison there; the local SQLite fallback keeps
// integer ids and still needs the range form.
async function deleteAllRows(tableName) {
  if (isSupabaseTable(tableName)) {
    return await from(tableName).delete().not('id', 'is', null);
  }
  return await from(tableName).delete().gte('id', 0);
}

app.post('/api/data/reset', adminMiddleware, async (req, res) => {
  try {
    await deleteAllRows('order_tracking');
    await deleteAllRows('order_items');
    await deleteAllRows('order_offers');
    await deleteAllRows('order_refunds');
    await deleteAllRows('orders');
    await deleteAllRows('return_requests');
    await deleteAllRows('product_images');
    await deleteAllRows('products');
    await deleteAllRows('categories');
    await deleteAllRows('testimonials');
    await deleteAllRows('messages');
    await deleteAllRows('wishlist');
    await deleteAllRows('recently_viewed');
    await deleteAllRows('reviews');
    await deleteAllRows('coupons');
    await deleteAllRows('customers');
    await deleteAllRows('subscribers');
    await deleteAllRows('site_analytics');
    await deleteAllRows('size_chart');

    await supabase.from('hero').upsert({
      id: 1, heading: 'Welcome to Aryal Store',
      subtext: 'Your one-stop destination for clothes, stationery, cosmetics, and cylinder refills at unbeatable prices.'
    }, { onConflict: 'id' });

    await supabase.from('about').upsert({
      id: 1, title: 'About Us', heading: 'Why Choose Aryal Store?',
      desc1: 'At Aryal Store, we are committed to providing our customers with top-quality products and exceptional service. Founded with a passion for excellence, we have grown to become a trusted name in the community.',
      desc2: 'We specialize in clothes, stationery, cosmetics, and LPG cylinder refills. We carefully curate every product in our collection to ensure you get nothing but the best. Your satisfaction is our top priority.',
      features: 'Quality Products, Fast Delivery, 24/7 Support, Secure Payment'
    }, { onConflict: 'id' });

    await supabase.from('contact').upsert({
      id: 1, address: 'Satyawati 06, Ullikhola Bazar, Gulmi',
      phone: '+977 9867135403 / +977 9844758909',
      email: 'info@aryalstore.com', hours: 'Sun-Sat: 6:00 AM - 7:00 PM',
      lat: '28.0340872', lng: '83.4126681'
    }, { onConflict: 'id' });

    let jsonProducts = [];
    try {
      jsonProducts = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'all-products.json'), 'utf8'));
      console.log('Loaded ' + jsonProducts.length + ' products from data/all-products.json for reset');
    } catch (e) {
      console.log('data/all-products.json not found, using only inline defaults');
    }

    const defaultProducts = [
      { name: "Men's T-Shirt", category: 'clothes', desc: 'Premium cotton t-shirts in various sizes and colors.', price: 'Rs. 899', stock_count: 100, is_featured: true, is_new: true, sizes: 'S,M,L,XL', colors: 'Black,White,Grey,Navy', material: '100% Cotton', care_instructions: 'Machine wash cold. Tumble dry low.', fit_info: 'Regular fit. Model wears size M.', brand: 'Casual Wear', sku: 'TSH-001' },
      { name: "Women's Kurti", category: 'clothes', desc: 'Trendy and comfortable kurtis for everyday wear.', price: 'Rs. 1299', stock_count: 80, is_featured: true, sizes: 'S,M,L,XL', colors: 'Red,Blue,Green,Pink', material: 'Cotton Blend', care_instructions: 'Hand wash recommended.', fit_info: 'Regular fit. Model height 5\'6" wears size M.', brand: 'Ethnic Wear', sku: 'KUR-001' },
      { name: 'Kids Wear', category: 'clothes', desc: 'Colorful and durable outfits for children of all ages.', price: 'Rs. 699', stock_count: 120, sizes: '2Y,4Y,6Y,8Y,10Y', colors: 'Multi', material: 'Cotton', care_instructions: 'Machine wash gentle.', fit_info: 'Comfortable fit for active kids.', brand: 'Kids Fashion', sku: 'KID-001' },
      { name: 'Gel Pens Set', category: 'stationery', desc: 'Pack of 12 smooth writing gel pens in assorted colors.', price: 'Rs. 199', stock_count: 200, colors: 'Assorted', material: 'Plastic, Ink', brand: 'Stationery Brands', sku: 'PEN-001' },
      { name: 'Spiral Notebooks', category: 'stationery', desc: 'High-quality A4 notebooks with 200 pages each.', price: 'Rs. 249', stock_count: 150, colors: 'Red,Blue,Green', material: 'Paper', brand: 'Office Supplies', sku: 'NBK-001' },
      { name: 'Pencil Box Set', category: 'stationery', desc: 'Complete stationery kit with pencils, eraser, sharpener & ruler.', price: 'Rs. 349', stock_count: 100, colors: 'Blue,Pink', material: 'Wood, Plastic, Metal', brand: 'School Supplies', sku: 'PEN-002' },
      { name: 'Face Cream', category: 'cosmetics', desc: 'Moisturizing face cream with vitamin E for glowing skin.', price: 'Rs. 449', stock_count: 90, is_new: true, sizes: '50ml,100ml', material: 'Natural ingredients', care_instructions: 'Apply twice daily.', fit_info: 'Suitable for all skin types.', brand: 'Beauty Brands', sku: 'CRM-001' },
      { name: 'Matte Lipstick', category: 'cosmetics', desc: 'Long-lasting matte lipstick available in 10 stunning shades.', price: 'Rs. 399', stock_count: 150, is_trending: true, colors: 'Red,Pink,Nude,Berry,Coral', material: 'Wax, Oils, Pigments', care_instructions: 'Store in cool dry place.', brand: 'Beauty Brands', sku: 'LIP-001' },
      { name: 'Perfume Spray', category: 'cosmetics', desc: 'Premium long-lasting fragrance for men and women.', price: 'Rs. 799', stock_count: 60, sizes: '30ml,50ml,100ml', material: 'Alcohol-based fragrance', care_instructions: 'Spray on pulse points.', brand: 'Luxury Scents', sku: 'PER-001' },
      { name: 'LPG Gas Cylinder (13.2kg)', category: 'cylinder', desc: 'Standard household LPG cylinder with safety seal.', price: 'Rs. 1850', stock_count: 30, is_featured: true, material: 'Steel with safety valve', care_instructions: 'Keep upright. Store in ventilated area.', brand: 'Gas Corp', sku: 'CYL-001' },
      { name: 'LPG Gas Cylinder (5kg)', category: 'cylinder', desc: 'Portable LPG cylinder ideal for small households & camping.', price: 'Rs. 950', stock_count: 25, material: 'Steel', care_instructions: 'Keep upright.', brand: 'Gas Corp', sku: 'CYL-002' },
      { name: 'Cylinder Refill Service', category: 'cylinder', desc: 'Fast and safe cylinder refill with doorstep delivery.', price: 'Rs. 1650', stock_count: 50, care_instructions: 'Schedule delivery.', brand: 'Gas Corp', sku: 'REF-001' },
      { name: 'Plastic School Shoes', category: 'kids', desc: 'Durable plastic school shoes for kids, black color. Comfortable and easy to clean.', price: 'Rs. 250', compare_price: 'Rs. 350', stock_count: 10, sizes: 'Small,Large', colors: 'Black', material: 'Plastic, Rubber', care_instructions: 'Wipe clean with damp cloth.', fit_info: 'Standard fit.', brand: 'Kids Footwear', sku: 'KSH-001', image: 'https://images.unsplash.com/photo-1542291026-7eec264c27ff?w=400' },
      { name: 'Leather School Shoes', category: 'kids', desc: 'Premium leather school shoes for kids, black. Sturdy build with comfortable sole.', price: 'Rs. 550', compare_price: 'Rs. 600', stock_count: 10, sizes: 'Small,Large', colors: 'Black', material: 'Leather', care_instructions: 'Polish regularly. Keep away from water.', fit_info: 'Standard fit.', brand: 'Kids Footwear', sku: 'KSH-002', image: 'https://images.unsplash.com/photo-1606107557195-0e29a4b5b4aa?w=400' },
      { name: 'Kids Slipper', category: 'kids', desc: 'Soft and comfortable slippers for kids, small size. Perfect for everyday wear.', price: 'Rs. 250', compare_price: 'Rs. 300', stock_count: 5, sizes: 'Small', material: 'Rubber', care_instructions: 'Wipe clean.', fit_info: 'Regular fit.', brand: 'Kids Footwear', sku: 'KSL-001', image: 'https://images.unsplash.com/photo-1603487742138-4c4aad71fef0?w=400' },
      { name: "Men's Slipper", category: 'men', desc: 'Comfortable slippers for men, large size. Lightweight and durable for daily use.', price: 'Rs. 350', compare_price: 'Rs. 370', stock_count: 10, sizes: 'Large', material: 'Rubber', care_instructions: 'Wipe clean.', fit_info: 'Regular fit.', brand: 'Men Footwear', sku: 'MSL-001', image: 'https://images.unsplash.com/photo-1603487742138-4c4aad71fef0?w=400' },
      { name: 'Small Copy', category: 'stationery', desc: 'Small sized notebook, perfect for quick notes and school work.', price: 'Rs. 50', stock_count: 100, material: 'Paper', brand: 'School Supplies', sku: 'CPY-001', image: 'https://images.unsplash.com/photo-1531346680769-a1d79b57de5c?w=400' },
      { name: 'Copy Notebook (80 Pages)', category: 'stationery', desc: 'Standard 80-page notebook for school and office use. Ruled pages.', price: 'Rs. 80', stock_count: 20, material: 'Paper', brand: 'School Supplies', sku: 'CPY-002', image: 'https://images.unsplash.com/photo-1531346680769-a1d79b57de5c?w=400' },
      { name: 'Copy Notebook (100 Pages)', category: 'stationery', desc: '100-page ruled notebook, ideal for extensive note-taking.', price: 'Rs. 100', stock_count: 20, material: 'Paper', brand: 'School Supplies', sku: 'CPY-003', image: 'https://images.unsplash.com/photo-1531346680769-a1d79b57de5c?w=400' },
      { name: 'Small Drawing Copy', category: 'stationery', desc: 'Small drawing book for sketching and art practice. 20 pages.', price: 'Rs. 20', stock_count: 20, material: 'Paper', brand: 'Art Supplies', sku: 'DRW-001', image: 'https://images.unsplash.com/photo-1513364776144-60967b0f800f?w=400' },
      { name: 'Large Drawing Copy', category: 'stationery', desc: 'Large size drawing book for artists and students. 20 pages.', price: 'Rs. 50', stock_count: 20, material: 'Paper', brand: 'Art Supplies', sku: 'DRW-002', image: 'https://images.unsplash.com/photo-1513364776144-60967b0f800f?w=400' },
      { name: 'Ball Pen (Black)', category: 'stationery', desc: 'Smooth writing ball pen with black ink. Reliable for daily use.', price: 'Rs. 10', stock_count: 20, colors: 'Black', material: 'Plastic, Ink', brand: 'Stationery Brands', sku: 'PEN-003', image: 'https://images.unsplash.com/photo-1583485088034-697b5bc54ccd?w=400' },
      { name: 'Ball Pen (Blue)', category: 'stationery', desc: 'Smooth writing ball pen with blue ink. Ideal for office and school.', price: 'Rs. 10', stock_count: 20, colors: 'Blue', material: 'Plastic, Ink', brand: 'Stationery Brands', sku: 'PEN-004', image: 'https://images.unsplash.com/photo-1583485088034-697b5bc54ccd?w=400' },
      { name: 'Gel Pen (Blue)', category: 'stationery', desc: 'Premium gel pen with smooth blue ink flow. Comfortable grip.', price: 'Rs. 10', stock_count: 20, colors: 'Blue', material: 'Plastic, Ink, Gel', brand: 'Stationery Brands', sku: 'PEN-005', image: 'https://images.unsplash.com/photo-1583485088034-697b5bc54ccd?w=400' },
      { name: 'White Chart Paper (Big)', category: 'stationery', desc: 'Large white chart paper for projects and presentations.', price: 'Rs. 20', stock_count: 20, sizes: 'Big', colors: 'White', material: 'Paper', care_instructions: 'Keep flat and dry.', brand: 'Art Supplies', sku: 'CHT-001', image: 'https://images.unsplash.com/photo-1544816155-12df9643f363?w=400' },
      { name: 'Colorful Chart Paper (Small)', category: 'stationery', desc: 'Assorted colorful chart paper sheets, small size. Perfect for crafts.', price: 'Rs. 5', stock_count: 20, sizes: 'Small', colors: 'Assorted', material: 'Paper', care_instructions: 'Keep flat and dry.', brand: 'Art Supplies', sku: 'CHT-002', image: 'https://images.unsplash.com/photo-1544816155-12df9643f363?w=400' },
      { name: 'Graph Copy Notebook', category: 'stationery', desc: 'Graph ruled notebook for mathematics and technical drawing.', price: 'Rs. 20', stock_count: 20, sizes: 'Small', material: 'Paper', care_instructions: 'Keep dry.', brand: 'School Supplies', sku: 'GRF-001', image: 'https://images.unsplash.com/photo-1533749871417-f3ce8d3a80fc?w=400' },
      { name: 'Lipstick', category: 'cosmetics', desc: 'Long-lasting lipstick with smooth texture. Available in multiple shades.', price: 'Rs. 100', stock_count: 20, material: 'Wax, Oils, Pigments', care_instructions: 'Store in cool dry place.', brand: 'Beauty Brands', sku: 'LIP-002', image: 'https://images.unsplash.com/photo-1617897903246-719242758050?w=400' },
      { name: 'Bindi', category: 'cosmetics', desc: 'Colorful traditional bindi pack. Perfect for cultural and daily wear.', price: 'Rs. 10', stock_count: 20, colors: 'Assorted', material: 'Adhesive, Foam', care_instructions: 'Keep dry.', brand: 'Ethnic Accessories', sku: 'BIN-001', image: 'https://images.unsplash.com/photo-1611930022073-b7a4ba5fcccd?w=400' }
    ];
    for (const p of jsonProducts) {
      defaultProducts.push({
        name: p.name, category: p.category || 'clothes', desc: p.description || p.name,
        price: p.price ? 'Rs. ' + p.price : '', compare_price: p.compare_price ? 'Rs. ' + p.compare_price : '',
        stock_count: p.stock || 50, image: p.image_url || '', brand: 'Daraz Fashion',
        icon: 'fas fa-tshirt', gradient: 'linear-gradient(135deg, #e94560, #d63851)'
      });
    }
    const batchSize = 50;
    for (let i = 0; i < defaultProducts.length; i += batchSize) {
      const batch = defaultProducts.slice(i, i + batchSize).map(function(p) {
        var mapped = Object.assign({}, p);
        mapped.description = mapped.description || mapped.desc || '';
        mapped.image_url = mapped.image_url || mapped.image || '';
        mapped.stock = mapped.stock ?? mapped.stock_count ?? 0;
        delete mapped.desc; delete mapped.image; delete mapped.stock_count;
        return Object.assign({ status: 'active', sold_count: 0, is_featured: false, is_new: false, is_best_seller: false, is_trending: false, subcategory: '', images: '', video_url: '', care_instructions: p.care_instructions || '', fit_info: p.fit_info || '', icon: p.icon || 'fas fa-tshirt', gradient: p.gradient || 'linear-gradient(135deg, #e94560, #d63851)' }, mapped);
      });
      const { error } = await supabase.from('products').insert(batch);
      if (error) console.error('Batch insert error:', error.message);
    }

    await supabase.from('testimonials').insert([
      { name: 'Ram Kumar', label: 'Regular Customer', text: 'Amazing quality and super fast delivery! Aryal Store never disappoints. I recommend them to everyone I know.', stars: 5 },
      { name: 'Sita Pokharel', label: 'Happy Shopper', text: 'Great prices and excellent customer service. The team went above and beyond to help me with my order.', stars: 5 },
      { name: 'Anil Gurung', label: 'Verified Buyer', text: 'The products are exactly as described. High quality and affordable. My go-to store for everything I need.', stars: 5 }
    ]);

    await supabase.from('categories').upsert([
      { name: 'Clothes', slug: 'clothes', parent_id: 0, description: 'Fashion for men, women, and kids', image: '' },
      { name: 'Men', slug: 'men', parent_id: 1, description: "Men's fashion collection", image: '' },
      { name: 'Women', slug: 'women', parent_id: 1, description: "Women's fashion collection", image: '' },
      { name: 'Kids', slug: 'kids', parent_id: 1, description: 'Kids fashion collection', image: '' },
      { name: 'Accessories', slug: 'accessories', parent_id: 0, description: 'Fashion accessories', image: '' },
      { name: 'Stationery', slug: 'stationery', parent_id: 0, description: 'Office and school supplies', image: '' },
      { name: 'Cosmetics', slug: 'cosmetics', parent_id: 0, description: 'Beauty and personal care', image: '' },
      { name: 'Cylinder', slug: 'cylinder', parent_id: 0, description: 'LPG gas cylinders and refills', image: '' }
    ], { onConflict: 'slug', ignoreDuplicates: true });

    const sizeChartData = {
      clothes: { XS: { chest: '32-34', waist: '26-28', hips: '34-36' }, S: { chest: '34-36', waist: '28-30', hips: '36-38' }, M: { chest: '36-38', waist: '30-32', hips: '38-40' }, L: { chest: '38-40', waist: '32-34', hips: '40-42' }, XL: { chest: '40-42', waist: '34-36', hips: '42-44' }, XXL: { chest: '42-44', waist: '36-38', hips: '44-46' } }
    };
    for (const cat of Object.keys(sizeChartData)) {
      const sizes = sizeChartData[cat];
      for (const size of Object.keys(sizes)) {
        await supabase.from('size_chart').insert({ category: cat, size: size, measurements: JSON.stringify(sizes[size]) });
      }
    }

    await supabase.from('coupons').insert([
      { code: 'WELCOME10', description: '10% off on your first order', discount_type: 'percentage', discount_value: 10, min_order_amount: 0, max_discount_amount: 500, max_uses: 100, is_active: true },
      { code: 'SAVE20', description: 'Rs. 20 off on orders above Rs. 1000', discount_type: 'fixed', discount_value: 200, min_order_amount: 1000, max_discount_amount: 200, max_uses: 50, is_active: true },
      { code: 'FREESHIP', description: 'Free shipping on your order', discount_type: 'fixed', discount_value: 100, min_order_amount: 500, max_discount_amount: 100, max_uses: 200, is_active: true }
    ]);

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== RECOMMENDATIONS ==========
app.get('/api/recommendations/:product_id', async (req, res) => {
  try {
    const { data: product } = await supabase.from('products').select('*').eq('id', req.params.product_id).maybeSingle();
    if (!product) return res.json([]);
    const { data: sameCategory } = await supabase
      .from('products')
      .select('*')
      .eq('category', product.category)
      .neq('id', req.params.product_id)
      .eq('status', 'active')
      .order('sold_count', { ascending: false })
      .limit(4);
    if (sameCategory.length >= 4) return res.json(sameCategory);
    const { data: orderItems } = await from('order_items').select('order_id').eq('product_id', req.params.product_id);
    let alsoBought = [];
    if (orderItems && orderItems.length) {
      const orderIds = orderItems.map(function(o) { return o.order_id; });
      const { data: otherItems } = await from('order_items').select('product_id').in('order_id', orderIds).neq('product_id', req.params.product_id);
      if (otherItems && otherItems.length) {
        const productIds = [...new Set(otherItems.map(function(i) { return i.product_id; }))];
        const { data: products } = await supabase.from('products').select('*').in('id', productIds).eq('status', 'active').order('sold_count', { ascending: false }).limit(4);
        alsoBought = products || [];
      }
    }
    const combined = sameCategory.concat(alsoBought.filter(function(p) { return !sameCategory.find(function(sp) { return String(sp.id) === String(p.id); }); }));
    res.json(combined.slice(0, 4));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== SEED DATABASE ==========
app.post('/api/seed', adminMiddleware, async (req, res) => {
  try {
    const { importAll } = require('./import-products');
    await importAll(false);
    const { data: products } = await supabase.from('products').select('category');
    const counts = {};
    for (const p of products || []) {
      counts[p.category] = (counts[p.category] || 0) + 1;
    }
    const result = Object.entries(counts).map(function(e) { return { category: e[0], cnt: e[1] }; }).sort(function(a, b) { return a.category.localeCompare(b.category); });
    res.json({ success: true, products: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== PASSWORD RESET PAGE ==========
app.get('/reset-password', (req, res) => {
  const token = req.query.token || '';
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Reset Password - Aryal Store</title><style>
    *{margin:0;padding:0;box-sizing:border-box}body{font-family:'Segoe UI',sans-serif;background:#f5f5f5;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}
    .reset-card{background:#fff;border-radius:16px;padding:40px;max-width:420px;width:100%;box-shadow:0 10px 40px rgba(0,0,0,0.1)}.reset-card h2{color:#1a1a2e;margin-bottom:6px}
    .reset-card h2 span{color:#e94560}.reset-card p{color:#888;font-size:0.9rem;margin-bottom:20px}
    .form-group{margin-bottom:14px}.form-group label{display:block;font-weight:600;font-size:0.82rem;color:#555;margin-bottom:4px}
    .form-group input{width:100%;padding:11px 14px;border:2px solid #eee;border-radius:10px;font-size:0.9rem;outline:none;font-family:inherit;transition:border 0.3s}
    .form-group input:focus{border-color:#e94560}.btn{display:inline-block;padding:12px 30px;border-radius:50px;font-size:0.95rem;font-weight:600;cursor:pointer;border:none;transition:all 0.3s;font-family:inherit;width:100%;text-align:center}
    .btn-primary{background:#e94560;color:#fff}.btn-primary:hover{background:#d63851}
    .btn:disabled{opacity:0.6;cursor:not-allowed}.msg{margin-top:12px;font-size:0.85rem;text-align:center;padding:10px;border-radius:8px;display:none}
    .msg.error{display:block;background:#ffe0e0;color:#e74c3c}.msg.success{display:block;background:#d4edda;color:#27ae60}.strength{font-size:0.78rem;margin-top:4px;display:none}
  </style></head><body>
  <div class="reset-card">
    <h2><span>Aryal</span> Store</h2>
    <p>Enter your new password below.</p>
    <input type="hidden" id="resetToken" value="${token}">
    <div class="form-group"><label>New Password</label><input type="password" id="newPwd" placeholder="Min 8 characters with uppercase, lowercase & number" oninput="checkStrength(this.value)"></div>
    <div id="strength" class="strength"></div>
    <div class="form-group"><label>Confirm Password</label><input type="password" id="confirmPwd" placeholder="Re-enter password"></div>
    <button class="btn btn-primary" id="resetBtn" onclick="handleReset()">Reset Password</button>
    <div id="msg" class="msg"></div>
  </div>
  <script>
    function checkStrength(p){var e=[];p.length<8&&e.push('8+ chars');!/[A-Z]/.test(p)&&e.push('Uppercase');!/[a-z]/.test(p)&&e.push('Lowercase');!/[0-9]/.test(p)&&e.push('Number');var s=document.getElementById('strength');if(!p){s.style.display='none';return}s.style.display='block';s.innerHTML=e.length===0?'<span style="color:#27ae60;"><i class="fas fa-check-circle"></i> Strong password</span>':'<span style="color:#e74c3c;">'+e.join(' | ')+'</span>'}
    async function handleReset(){var t=document.getElementById('resetToken').value,p=document.getElementById('newPwd').value,c=document.getElementById('confirmPwd').value,m=document.getElementById('msg');if(!p||!c){m.className='msg error';m.textContent='Please fill in all fields';return}
    if(p!==c){m.className='msg error';m.textContent='Passwords do not match';return}
    if(p.length<8||!/[A-Z]/.test(p)||!/[a-z]/.test(p)||!/[0-9]/.test(p)){m.className='msg error';m.textContent='Password must be 8+ chars with uppercase, lowercase & number';return}
    var btn=document.getElementById('resetBtn');btn.disabled=true;btn.textContent='Resetting...'
    try{var r=await fetch('/api/auth/reset-password',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:t,password:p,confirmPassword:c})});var d=await r.json()
    if(!r.ok){m.className='msg error';m.textContent=d.error||'Reset failed'}else{m.className='msg success';m.textContent='Password reset successfully! Redirecting to login...';setTimeout(function(){window.location.href='/'},2000)}
    }catch(e){m.className='msg error';m.textContent='Network error'}finally{btn.disabled=false;btn.textContent='Reset Password'}}
  </script>
  </body></html>`);
});

// ========== ADMIN PAGE ROUTE ==========
// Serve the admin dashboard at /admin (and /admin/) so typing "admin" in the URL opens it.
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});
app.get('/admin/', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// ========== BULK PRODUCT IMPORT (CSV) ==========
// POST /api/products/bulk-import  body: { products: [ {...}, ... ] }
app.post('/api/products/bulk-import', adminMiddleware, async (req, res) => {
  try {
    const rows = req.body.products;
    if (!Array.isArray(rows) || !rows.length) {
      return res.status(400).json({ error: 'No products provided. Send { products: [...] }.' });
    }
    const created = [];
    const failed = [];
    const VALID_CATEGORIES = ['clothes', 'men', 'women', 'kids', 'accessories', 'stationery', 'cosmetics', 'cylinder', 'shoes'];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || {};
      const name = (r.name || '').toString().trim();
      if (!name) { failed.push({ row: i + 1, error: 'Missing name' }); continue; }
      const category = (r.category || '').toString().trim().toLowerCase();
      if (!category) { failed.push({ row: i + 1, name, error: 'Missing category' }); continue; }
      if (!VALID_CATEGORIES.includes(category)) { failed.push({ row: i + 1, name, error: 'Invalid category: ' + category }); continue; }

      let price = r.price, compare = r.compare_price;
      const parseNPR = (v) => {
        if (v === undefined || v === null || v === '') return '';
        return 'Rs. ' + parseFloat(String(v).replace(/[^0-9.]/g, ''));
      };
      const normalizedPrice = parseNPR(price);
      if (normalizedPrice === '') { failed.push({ row: i + 1, name, error: 'Missing price' }); continue; }

      const payload = {
        name,
        category,
        subcategory: (r.subcategory || '').toString().trim(),
        description: (r.description || '').toString().trim(),
        price: normalizedPrice,
        cost_price: r.cost_price !== undefined && r.cost_price !== null && r.cost_price !== '' ? (parseFloat(String(r.cost_price).replace(/[^0-9.]/g, '')) || 0) : 0,
        compare_price: parseNPR(compare),
        image_url: (r.image_url || r.image || '').toString().trim(),
        brand: (r.brand || '').toString().trim(),
        sku: (r.sku || '').toString().trim(),
        sizes: (r.sizes || '').toString().trim(),
        colors: (r.colors || '').toString().trim(),
        material: (r.material || '').toString().trim(),
        care_instructions: (r.care_instructions || '').toString().trim(),
        fit_info: (r.fit_info || '').toString().trim(),
        stock: r.stock !== undefined && r.stock !== null && r.stock !== '' ? parseInt(r.stock) || 0 : 100,
        icon: (r.icon || 'fas fa-box').toString().trim(),
        gradient: (r.gradient || 'linear-gradient(135deg, #e94560, #d63851)').toString().trim(),
        is_featured: r.is_featured ? 1 : 0,
        is_new: r.is_new ? 1 : 0,
        is_best_seller: r.is_best_seller ? 1 : 0,
        is_trending: r.is_trending ? 1 : 0,
        status: 'active'
      };

      const { data, error } = await supabaseInsert('products', payload);
      if (error) { failed.push({ row: i + 1, name, error: error.message }); continue; }
      created.push(data && data[0] ? data[0] : { name });
    }

    res.json({ success: true, created: created.length, failed, createdCount: created.length, failedCount: failed.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== BULK PRODUCT IMPORT (raw CSV body) ==========
// POST /api/products/bulk-import-csv  body: { csv: "name,category,...\n..." }
app.post('/api/products/bulk-import-csv', adminMiddleware, async (req, res) => {
  try {
    const csvText = (req.body.csv || '').toString();
    if (!csvText.trim()) return res.status(400).json({ error: 'No CSV provided.' });

    const rows = parseCSV(csvText);
    if (!rows.length) return res.status(400).json({ error: 'CSV appears empty. Check your file.' });

    const products = rows.map(row => {
      const o = {};
      for (const k in row) {
        if (Object.prototype.hasOwnProperty.call(row, k)) o[k.trim().toLowerCase()] = (row[k] || '').toString().trim();
      }
      const truthy = (v) => ['1', 'true', 'yes', 'y', 'on'].includes(String(v).toLowerCase());
      return {
        name: o.name,
        category: o.category,
        subcategory: o.subcategory || '',
        description: o.description || o.desc || '',
        price: o.price,
        cost_price: o.cost_price || o.costprice || '',
        compare_price: o.compare_price || o.compareprice || '',
        image_url: o.image_url || o.image || '',
        brand: o.brand || '',
        sku: o.sku || '',
        sizes: o.sizes || '',
        colors: o.colors || '',
        material: o.material || '',
        care_instructions: o.care_instructions || '',
        fit_info: o.fit_info || '',
        stock: o.stock === '' || o.stock === undefined ? undefined : o.stock,
        is_featured: truthy(o.is_featured),
        is_new: truthy(o.is_new),
        is_best_seller: truthy(o.is_best_seller),
        is_trending: truthy(o.is_trending)
      };
    });

    return await importProductsIntoResponse(res, products);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function parseCSV(text) {
  const result = [];
  let rows = [];
  let parts = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; } }
      else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      parts.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      parts.push(field); field = '';
      rows.push(parts); parts = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || parts.length) { parts.push(field); rows.push(parts); }
  rows = rows.filter(r => r.length > 0 && r.some(c => String(c).trim() !== ''));
  if (!rows.length) return result;
  const header = rows[0].map(h => h.trim());
  for (let i = 1; i < rows.length; i++) {
    const obj = {};
    for (let c = 0; c < header.length; c++) obj[header[c]] = (rows[i][c] !== undefined ? rows[i][c] : '');
    result.push(obj);
  }
  return result;
}

async function importProductsIntoResponse(res, products) {
  const created = [];
  const failed = [];
  const VALID_CATEGORIES = ['clothes', 'men', 'women', 'kids', 'accessories', 'stationery', 'cosmetics', 'cylinder', 'shoes'];

  for (let i = 0; i < products.length; i++) {
    const r = products[i] || {};
    const name = (r.name || '').toString().trim();
    if (!name) { failed.push({ row: i + 1, error: 'Missing name' }); continue; }
    const category = (r.category || '').toString().trim().toLowerCase();
    if (!category) { failed.push({ row: i + 1, name, error: 'Missing category' }); continue; }
    if (!VALID_CATEGORIES.includes(category)) { failed.push({ row: i + 1, name, error: 'Invalid category: ' + category }); continue; }

    let price = r.price;
    const parseNPR = (v) => {
      if (v === undefined || v === null || v === '') return '';
      return 'Rs. ' + parseFloat(String(v).replace(/[^0-9.]/g, ''));
    };
    const normalizedPrice = parseNPR(price);
    if (normalizedPrice === '') { failed.push({ row: i + 1, name, error: 'Missing price' }); continue; }

    const payload = {
      name, category,
      subcategory: (r.subcategory || '').toString().trim(),
      description: (r.description || '').toString().trim(),
      price: normalizedPrice,
      cost_price: r.cost_price !== undefined && r.cost_price !== null && r.cost_price !== '' ? (parseFloat(String(r.cost_price).replace(/[^0-9.]/g, '')) || 0) : 0,
      compare_price: parseNPR(r.compare_price),
      image_url: (r.image_url || '').toString().trim(),
      brand: (r.brand || '').toString().trim(),
      sku: (r.sku || '').toString().trim(),
      sizes: (r.sizes || '').toString().trim(),
      colors: (r.colors || '').toString().trim(),
      material: (r.material || '').toString().trim(),
      care_instructions: (r.care_instructions || '').toString().trim(),
      fit_info: (r.fit_info || '').toString().trim(),
      stock: r.stock !== undefined && r.stock !== null && r.stock !== '' ? parseInt(r.stock) || 0 : 100,
      icon: (r.icon || 'fas fa-box').toString().trim(),
      gradient: (r.gradient || 'linear-gradient(135deg, #e94560, #d63851)').toString().trim(),
      is_featured: r.is_featured ? 1 : 0,
      is_new: r.is_new ? 1 : 0,
      is_best_seller: r.is_best_seller ? 1 : 0,
      is_trending: r.is_trending ? 1 : 0,
      status: 'active'
    };

    const { data, error } = await supabaseInsert('products', payload);
    if (error) { failed.push({ row: i + 1, name, error: error.message }); continue; }
    created.push(data && data[0] ? data[0] : { name });
  }

  res.json({ success: true, created: created.length, failed, createdCount: created.length, failedCount: failed.length });
}

app.get('/api/boot', async (req, res) => {
  try {
    const [aboutResult, contactResult, testimonialsResult, productsResult, featured, bestSellers, newArrivals, flashSales] = await Promise.all([
      supabase.from('about').select('title, heading, desc1, desc2, features').eq('id', 1).maybeSingle(),
      supabase.from('contact').select('*').eq('id', 1).maybeSingle(),
      supabase.from('testimonials').select('*').order('id'),
      getDefaultProductsPage(1, 12, ''),
      getShowcaseData('featured'),
      getShowcaseData('best-sellers'),
      getShowcaseData('new-arrivals'),
      getActiveFlashSales()
    ]);
    if (aboutResult.error) throw aboutResult.error;
    if (contactResult.error) throw contactResult.error;
    if (testimonialsResult.error) throw testimonialsResult.error;

    const products = productsResult.data || [];
    const total = typeof productsResult.count === 'number' ? productsResult.count : products.length;
    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
    res.json(stripProductCost({
      about: aboutResult.data || { title: '', heading: '', desc1: '', desc2: '', features: '' },
      contact: contactResult.data || { address: '', phone: '', email: '', hours: '', lat: '28.0340872', lng: '83.4126681', whatsapp: '' },
      testimonials: testimonialsResult.data || [],
      products: { items: products, total: total, page: 1, limit: 12, hasMore: products.length < total },
      featured: featured,
      bestSellers: bestSellers,
      newArrivals: newArrivals,
      flashSales: flashSales
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.use('/uploads', express.static(UPLOADS_DIR));
if (!process.env.VERCEL) app.use(express.static(path.join(__dirname)));

// SPA catch-all: serve index.html for any non-API, non-static-file route
app.get('*', (req, res) => {
  // Skip API routes
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  // Skip uploads
  if (req.path.startsWith('/uploads/')) return res.status(404).json({ error: 'Not found' });
  // Serve index.html for all other routes (SPA support)
  res.sendFile(path.join(__dirname, 'index.html'));
});

if (require.main === module) {
  app.listen(PORT, function() {
    console.log('Aryal Store backend running at http://localhost:' + PORT);
  });
  initDb().catch(function(err) {
    console.error('Database init warning (tables may already exist):', err.message);
  });
}

module.exports = app;
