const express = require('express');
const multer = require('multer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// ===== GRSAI 配置 =====
const GRSAI_BASE_URL = "https://grsai.dakka.com.cn";
const GRSAI_API_KEY = "sk-a1c7ff1ce99f4e03a5aed5ddb82dce58";

// ===== 管理员信息 =====
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "xinrui3035";

// ===== 积分定价 =====
const IMAGE_PRICING = {
    'gpt-image-2.6': { '1K': 2 },
    'gpt-image-2.6-flare': { '1K': 6, '2K': 12, '4K': 16 },
    'nano-banana-3': { '1K': 4, '2K': 8, '4K': 12 }
};
const VIDEO_PRICING = {
    'wan-3.0': { base: 2 },
    'happywan': { base: 3 },
    'agnes-video-2.5': { base: 1.5 }
};
const RES_MULTIPLIER = { '480p': 0.5, '720p': 1, '1080p': 2, '2k': 4 };

const VIDEO_MODELS = ['wan-3.0', 'happywan', 'agnes-video-2.5'];

// ===== 数据模式 =====
const USE_PG = !!process.env.DATABASE_URL;
const USERS_FILE = path.join(__dirname, 'users.json');
let pool = null;
let jsonUsers = {};

// ===== 幂等缓存：防止网络断开重试导致重复扣费 =====
const idempotencyCache = new Map(); // clientRequestId -> { promise, timestamp }

setInterval(() => {
    const now = Date.now();
    for (const [key, val] of idempotencyCache.entries()) {
        if (now - val.timestamp > 10 * 60 * 1000) {
            idempotencyCache.delete(key);
        }
    }
}, 60 * 1000);

function normalizeUser(key, v) {
    return {
        phone: v.phone || key,
        nickname: v.nickname || v.name || key,
        password: v.password || key,
        credits: Number(v.credits ?? 0),
        totalGenerated: Number(v.totalGenerated ?? v.total_generated ?? 0),
        history: Array.isArray(v.history) ? v.history : [],
        rechargeHistory: Array.isArray(v.rechargeHistory) ? v.rechargeHistory : [],
        createdAt: v.createdAt || null
    };
}

function loadJsonUsers() {
    try {
        if (fs.existsSync(USERS_FILE)) {
            const raw = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
            const result = {};
            for (const [k, v] of Object.entries(raw)) {
                const u = normalizeUser(k, v);
                result[u.phone] = u;
            }
            jsonUsers = result;
        }
    } catch (e) {
        console.error('读取 users.json 失败:', e);
        jsonUsers = {};
    }
}

function saveJsonUsers() {
    try {
        fs.writeFileSync(USERS_FILE, JSON.stringify(jsonUsers, null, 2));
    } catch (e) {
        console.error('保存 users.json 失败:', e);
    }
}

if (USE_PG) {
    const { Pool } = require('pg');
    const isRemote = process.env.DATABASE_URL.includes('railway') ||
                     process.env.DATABASE_URL.includes('rlwy.net') ||
                     process.env.DATABASE_URL.includes('sslmode=require');
    pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: isRemote ? { rejectUnauthorized: false } : false
    });
}

async function initDB() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
            phone TEXT PRIMARY KEY,
            nickname TEXT NOT NULL,
            password TEXT NOT NULL,
            credits INTEGER DEFAULT 0,
            total_generated INTEGER DEFAULT 0,
            created_at TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS generation_history (
            id SERIAL PRIMARY KEY,
            user_phone TEXT REFERENCES users(phone) ON DELETE CASCADE,
            task_id TEXT,
            timestamp TIMESTAMPTZ DEFAULT NOW(),
            prompt TEXT,
            model TEXT,
            type TEXT,
            url TEXT,
            size TEXT,
            ratio TEXT,
            duration TEXT,
            resolution TEXT,
            success BOOLEAN DEFAULT TRUE
        );
        CREATE TABLE IF NOT EXISTS recharge_history (
            id SERIAL PRIMARY KEY,
            user_phone TEXT REFERENCES users(phone) ON DELETE CASCADE,
            timestamp TIMESTAMPTZ DEFAULT NOW(),
            amount INTEGER,
            after_credits INTEGER,
            note TEXT
        );
    `);

    const countRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM users');
    if (countRes.rows[0].cnt === 0 && fs.existsSync(USERS_FILE)) {
        try {
            const raw = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
            for (const [key, v] of Object.entries(raw)) {
                const u = normalizeUser(key, v);
                await pool.query(
                    `INSERT INTO users (phone, nickname, password, credits, total_generated, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (phone) DO NOTHING`,
                    [u.phone, u.nickname, u.password, u.credits, u.totalGenerated, u.createdAt || new Date().toISOString()]
                );
                for (const h of u.history) {
                    const isVid = h.type === 'video' || VIDEO_MODELS.includes(h.model) || /\.(mp4|webm|mov)(\?|$)/i.test(h.url || '');
                    const hType = h.type || (isVid ? 'video' : 'image');
                    await pool.query(
                        `INSERT INTO generation_history
                         (user_phone, task_id, timestamp, prompt, model, type, url, size, ratio, duration, resolution, success)
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                        [
                            u.phone, h.taskId || null, h.timestamp || new Date().toISOString(),
                            h.prompt || '', h.model || '', hType, h.url || null,
                            h.size || null, h.ratio || null, h.duration || null,
                            h.resolution || null, h.success !== false
                        ]
                    );
                }
                for (const r of u.rechargeHistory) {
                    await pool.query(
                        `INSERT INTO recharge_history (user_phone, timestamp, amount, after_credits, note)
                         VALUES ($1,$2,$3,$4,$5)`,
                        [
                            u.phone, r.timestamp || new Date().toISOString(),
                            Number(r.amount ?? 0),
                            Number(r.afterCredits ?? r.after_credits ?? u.credits),
                            r.note || ''
                        ]
                    );
                }
            }
            console.log('✅ 已自动将 users.json 旧数据迁移到 PostgreSQL');
        } catch (e) {
            console.error('自动迁移 users.json 失败:', e.message);
        }
    }
    console.log('✅ PostgreSQL 数据库表初始化完成');
}

// ===== 数据层操作 =====
async function getAuthUser(req) {
    const phone = req.headers['x-phone'];
    const pwd = req.headers['x-password'];
    if (!phone || !pwd) return null;
    if (USE_PG) {
        const { rows } = await pool.query('SELECT * FROM users WHERE phone = $1 AND password = $2', [phone, pwd]);
        if (!rows[0]) return null;
        return { ...rows[0], totalGenerated: rows[0].total_generated };
    } else {
        const u = jsonUsers[phone];
        if (!u || u.password !== pwd) return null;
        return u;
    }
}

async function registerUser(nickname, phone, password) {
    if (USE_PG) {
        const existing = await pool.query('SELECT phone FROM users WHERE phone = $1', [phone]);
        if (existing.rows.length > 0) return { error: '该手机号已注册，请直接登录' };
        await pool.query(
            'INSERT INTO users (phone, nickname, password, credits, total_generated) VALUES ($1, $2, $3, 0, 0)',
            [phone, nickname, password]
        );
    } else {
        if (jsonUsers[phone]) return { error: '该手机号已注册，请直接登录' };
        jsonUsers[phone] = {
            phone, nickname, password, credits: 0, totalGenerated: 0,
            history: [], rechargeHistory: [], createdAt: new Date().toISOString()
        };
        saveJsonUsers();
    }
    return { user: { phone, nickname, password, credits: 0, totalGenerated: 0 } };
}

async function loginUser(phone, password) {
    let u = null;
    if (USE_PG) {
        const { rows } = await pool.query('SELECT * FROM users WHERE phone = $1', [phone]);
        if (rows[0]) {
            u = {
                phone: rows[0].phone, nickname: rows[0].nickname, password: rows[0].password,
                credits: rows[0].credits, totalGenerated: rows[0].total_generated
            };
        }
    } else {
        const raw = jsonUsers[phone];
        if (raw) {
            u = {
                phone: raw.phone, nickname: raw.nickname, password: raw.password,
                credits: raw.credits, totalGenerated: raw.totalGenerated
            };
        }
    }
    if (!u || u.password !== password) return null;
    return u;
}

async function getStatsForUser(phone) {
    if (USE_PG) {
        const uRes = await pool.query('SELECT * FROM users WHERE phone = $1', [phone]);
        if (!uRes.rows[0]) return null;
        const u = uRes.rows[0];
        const hist = await pool.query(
            'SELECT * FROM generation_history WHERE user_phone = $1 ORDER BY timestamp DESC LIMIT 100',
            [phone]
        );
        return {
            name: u.nickname, phone: u.phone, credits: u.credits, totalGenerated: u.total_generated,
            history: hist.rows.map(h => {
                const isVid = h.type === 'video' || VIDEO_MODELS.includes(h.model) || /\.(mp4|webm|mov)(\?|$)/i.test(h.url || '');
                return {
                    taskId: h.task_id, timestamp: h.timestamp, prompt: h.prompt, model: h.model,
                    type: isVid ? 'video' : (h.type || 'image'), url: h.url, size: h.size,
                    ratio: h.ratio, duration: h.duration, resolution: h.resolution, success: h.success
                };
            })
        };
    } else {
        const u = jsonUsers[phone];
        if (!u) return null;
        return {
            name: u.nickname, phone: u.phone, credits: u.credits, totalGenerated: u.totalGenerated || 0,
            history: (u.history || []).map(h => {
                const isVid = h.type === 'video' || VIDEO_MODELS.includes(h.model) || /\.(mp4|webm|mov)(\?|$)/i.test(h.url || '');
                return { ...h, type: isVid ? 'video' : (h.type || 'image') };
            })
        };
    }
}

async function deductCredits(phone, cost) {
    if (USE_PG) {
        const res = await pool.query(
            'UPDATE users SET credits = credits - $1 WHERE phone = $2 AND credits >= $1 RETURNING credits',
            [cost, phone]
        );
        if (res.rowCount === 0) return null;
        return res.rows[0].credits;
    } else {
        const u = jsonUsers[phone];
        if (!u || u.credits < cost) return null;
        u.credits -= cost;
        saveJsonUsers();
        return u.credits;
    }
}

async function refundCredits(phone, amount) {
    if (amount <= 0) return;
    if (USE_PG) {
        await pool.query('UPDATE users SET credits = credits + $1 WHERE phone = $2', [amount, phone]);
    } else {
        const u = jsonUsers[phone];
        if (u) { u.credits += amount; saveJsonUsers(); }
    }
}

async function recordHistory(phone, data) {
    if (USE_PG) {
        if (data.taskId) {
            const exists = await pool.query(
                'SELECT id FROM generation_history WHERE task_id = $1 AND user_phone = $2',
                [data.taskId, phone]
            );
            if (exists.rows.length > 0) return;
        }
        await pool.query(
            `INSERT INTO generation_history
             (user_phone, task_id, prompt, model, type, url, size, ratio, duration, resolution)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
                phone, data.taskId || null, data.prompt?.substring(0, 100) || '',
                data.model, data.type, data.url, data.size || null,
                data.ratio || null, data.duration || null, data.resolution || null
            ]
        );
        await pool.query('UPDATE users SET total_generated = total_generated + 1 WHERE phone = $1', [phone]);
    } else {
        const u = jsonUsers[phone];
        if (!u) return;
        if (data.taskId && (u.history || []).some(h => h.taskId === data.taskId)) return;
        u.totalGenerated = (u.totalGenerated || 0) + 1;
        u.history = u.history || [];
        u.history.unshift({
            taskId: data.taskId || undefined,
            timestamp: new Date().toISOString(),
            prompt: data.prompt?.substring(0, 100) || '',
            model: data.model, type: data.type, url: data.url,
            size: data.size || null, ratio: data.ratio || null,
            duration: data.duration || null, resolution: data.resolution || null,
            success: true
        });
        if (u.history.length > 100) u.history = u.history.slice(0, 100);
        saveJsonUsers();
    }
}

async function adminListUsersBasic() {
    if (USE_PG) {
        const usersRes = await pool.query(
            'SELECT phone, nickname, password, credits, total_generated, created_at FROM users ORDER BY created_at DESC'
        );
        return usersRes.rows.map(u => ({
            phone: u.phone, nickname: u.nickname, password: u.password,
            credits: u.credits, totalGenerated: u.total_generated, createdAt: u.created_at
        }));
    } else {
        return Object.values(jsonUsers)
            .map(u => ({
                phone: u.phone, nickname: u.nickname, password: u.password,
                credits: u.credits, totalGenerated: u.totalGenerated || 0, createdAt: u.createdAt || null
            }))
            .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    }
}

async function adminGetUserDetail(phone) {
    if (USE_PG) {
        const uRes = await pool.query(
            'SELECT phone, nickname, password, credits, total_generated, created_at FROM users WHERE phone = $1',
            [phone]
        );
        if (!uRes.rows[0]) return null;
        const u = uRes.rows[0];
        const hist = await pool.query(
            'SELECT * FROM generation_history WHERE user_phone = $1 ORDER BY timestamp DESC LIMIT 50',
            [phone]
        );
        const rech = await pool.query(
            'SELECT * FROM recharge_history WHERE user_phone = $1 ORDER BY timestamp DESC LIMIT 50',
            [phone]
        );
        return {
            phone: u.phone, nickname: u.nickname, password: u.password,
            credits: u.credits, totalGenerated: u.total_generated, createdAt: u.created_at,
            history: hist.rows.map(h => {
                const isVid = h.type === 'video' || VIDEO_MODELS.includes(h.model) || /\.(mp4|webm|mov)(\?|$)/i.test(h.url || '');
                return {
                    taskId: h.task_id, timestamp: h.timestamp, prompt: h.prompt, model: h.model,
                    type: isVid ? 'video' : (h.type || 'image'), url: h.url, size: h.size,
                    ratio: h.ratio, duration: h.duration, resolution: h.resolution, success: h.success
                };
            }),
            rechargeHistory: rech.rows.map(r => ({
                timestamp: r.timestamp, amount: r.amount,
                afterCredits: r.after_credits, after_credits: r.after_credits, note: r.note
            }))
        };
    } else {
        const u = jsonUsers[phone];
        if (!u) return null;
        return {
            phone: u.phone, nickname: u.nickname, password: u.password,
            credits: u.credits, totalGenerated: u.totalGenerated || 0, createdAt: u.createdAt || null,
            history: u.history || [],
            rechargeHistory: (u.rechargeHistory || []).map(r => ({
                timestamp: r.timestamp, amount: r.amount,
                afterCredits: r.afterCredits ?? r.after_credits,
                after_credits: r.afterCredits ?? r.after_credits, note: r.note
            }))
        };
    }
}

// ===== 计算与解析 =====
function calculateImageCost(model, size) {
    return IMAGE_PRICING[model]?.[size] || 2;
}
function calculateVideoCost(model, duration, resolution) {
    return Math.round((VIDEO_PRICING[model]?.base || 10) * (RES_MULTIPLIER[resolution] || 1) * duration);
}
const SIZE_TO_PIXEL = { '1K': '1024x1024', '2K': '2048x2048', '4K': '2880x2880' };

function enforceResolutionPrompt(prompt, targetSize) {
    let cleaned = prompt
        .replace(/\b(1k|2k|4k|8k)\b/gi, '')
        .replace(/(1K|2K|4K|8K)分辨率/gi, '')
        .trim();
    return `${cleaned}\n\n[System Strict Constraint: Output resolution must be exactly ${targetSize}.]`;
}

function parseGrsaiResponse(rawText) {
    if (!rawText) return null;
    try { return JSON.parse(rawText); } catch (_) {}
    let last = null;
    for (const line of rawText.split('\n')) {
        if (line.startsWith('data: ')) {
            const j = line.slice(6).trim();
            if (j && j !== '[DONE]') {
                try { last = JSON.parse(j); } catch (_) {}
            }
        }
    }
    return last;
}

function normalizeMime(mime) {
    if (!mime) return 'image/jpeg';
    if (mime === 'image/jpg') return 'image/jpeg';
    return mime;
}

// ===== 中间件 =====
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', mode: USE_PG ? 'postgres' : 'json', timestamp: Date.now() });
});

const storage = multer.memoryStorage();
const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

function verifyAdmin(req, res, next) {
    const pwd = req.headers['x-admin-password'];
    if (pwd !== ADMIN_PASSWORD) {
        return res.status(401).json({ success: false, error: '管理员信息错误，请重新验证' });
    }
    next();
}

// ===== 用户接口 =====
app.post('/api/register', async (req, res) => {
    try {
        const { nickname, phone, password } = req.body;
        if (!nickname?.trim() || !phone?.trim() || !password || password.length < 4) {
            return res.status(400).json({ success: false, error: '请填写完整信息，密码至少4位' });
        }
        const result = await registerUser(nickname.trim(), phone.trim(), password);
        if (result.error) return res.status(400).json({ success: false, error: result.error });
        res.json({ success: true, user: result.user });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/login', async (req, res) => {
    try {
        const { phone, password } = req.body;
        const user = await loginUser((phone || '').trim(), password);
        if (!user) return res.status(401).json({ success: false, error: '手机号或密码错误' });
        res.json({ success: true, user });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/me', async (req, res) => {
    try {
        const user = await getAuthUser(req);
        if (!user) return res.status(401).json({ success: false, error: '未登录' });
        res.json({
            success: true,
            user: {
                phone: user.phone, nickname: user.nickname, password: user.password,
                credits: user.credits, totalGenerated: user.totalGenerated ?? user.total_generated ?? 0
            }
        });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/stats', async (req, res) => {
    try {
        const user = await getAuthUser(req);
        if (!user) return res.status(401).json({ success: false, error: '请先登录' });
        const stats = await getStatsForUser(user.phone);
        res.json({ success: true, ...stats });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// ===== 生成与轮询 =====
app.post('/api/generate', upload.fields([{ name: 'images', maxCount: 3 }, { name: 'firstFrame', maxCount: 1 }]), async (req, res) => {
    try {
        const user = await getAuthUser(req);
        if (!user) return res.status(401).json({ success: false, error: '请先注册/登录账号' });

        const clientRequestId = (req.body.clientRequestId || '').toString().trim();

        // 幂等：如果同一个 clientRequestId 已在处理/已完成，直接共享同一个 Promise，避免重复扣费
        if (clientRequestId && idempotencyCache.has(clientRequestId)) {
            const cached = idempotencyCache.get(clientRequestId);
            try {
                const result = await cached.promise;
                return res.json(result);
            } catch (err) {
                idempotencyCache.delete(clientRequestId);
                return res.status(500).json({ success: false, error: err.message });
            }
        }

        const executeGenerate = async () => {
            const { type, prompt, model, size: rawSize, ratio, duration, resolution, quality, outputFormat, count = 1 } = req.body;
            if (!prompt) throw new Error('请输入提示词');

            const drawCount = parseInt(count) || 1;
            let size = rawSize || '1K';
            if (type === 'image' && model === 'gpt-image-2.6') size = '1K';

            if (type === 'video' && model === 'agnes-video-2.5' && parseInt(duration) > 12) {
                throw new Error('Agnes Video 2.5 最大支持 12 秒');
            }

            const singleCost = type === 'image'
                ? calculateImageCost(model, size)
                : calculateVideoCost(model, parseInt(duration), resolution);
            const totalCost = singleCost * drawCount;

            const afterCredits = await deductCredits(user.phone, totalCost);
            if (afterCredits === null) {
                const err = new Error(`积分不足，需要 ${totalCost} 积分，请充值`);
                err.statusCode = 402;
                throw err;
            }

            let taskIds = [];
            try {
                for (let i = 0; i < drawCount; i++) {
                    const grsaiBody = {
                        model,
                        prompt: type === 'image' ? enforceResolutionPrompt(prompt, size) : prompt,
                        replyType: 'async'
                    };

                    if (type === 'image') {
                        const imgFiles = req.files?.['images'] || [];
                        if (imgFiles.length > 0) {
                            grsaiBody.images = imgFiles.slice(0, 3).map(f => {
                                const mime = normalizeMime(f.mimetype);
                                return `data:${mime};base64,${f.buffer.toString('base64')}`;
                            });
                        }
                        if (model === 'gpt-image-2.6') {
                            grsaiBody.aspectRatio = '1024x1024';
                            if (quality) grsaiBody.quality = quality;
                            if (outputFormat) grsaiBody.outputFormat = outputFormat;
                        } else if (model === 'gpt-image-2.6-flare') {
                            grsaiBody.aspectRatio = SIZE_TO_PIXEL[size] || '1024x1024';
                            if (quality) grsaiBody.quality = quality;
                            if (outputFormat) grsaiBody.outputFormat = outputFormat;
                        } else {
                            grsaiBody.aspectRatio = 'auto';
                            grsaiBody.imageSize = size;
                        }
                    } else {
                        grsaiBody.aspectRatio = ratio || 'adaptive';
                        grsaiBody.resolution = resolution;
                        grsaiBody.duration = parseInt(duration);
                        if (req.files?.['firstFrame']?.[0]) {
                            const ff = req.files['firstFrame'][0];
                            grsaiBody.firstFrame = `data:${normalizeMime(ff.mimetype)};base64,${ff.buffer.toString('base64')}`;
                        }
                    }

                    console.log(`[提交任务 ${i + 1}/${drawCount}] 用户: ${user.phone}, 模型: ${model}, 参考图数: ${grsaiBody.images ? grsaiBody.images.length : 0}`);

                    const response = await fetch(`${GRSAI_BASE_URL}/v1/api/generate`, {
                        method: 'POST',
                        headers: {
                            'Authorization': `Bearer ${GRSAI_API_KEY}`,
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify(grsaiBody)
                    });

                    const rawText = await response.text();
                    const data = parseGrsaiResponse(rawText);

                    if (!response.ok || !data || data.status === 'failed') {
                        const errMsg = (data && (data.error || data.msg)) || rawText.slice(0, 200) || '提交任务失败';
                        throw new Error(errMsg);
                    }
                    if (!data.id) {
                        throw new Error('上游未返回任务 ID: ' + rawText.slice(0, 150));
                    }
                    taskIds.push(data.id);
                }

                const currentCredits = await (async () => {
                    if (USE_PG) {
                        const r = await pool.query('SELECT credits FROM users WHERE phone = $1', [user.phone]);
                        return r.rows[0]?.credits ?? afterCredits;
                    }
                    return jsonUsers[user.phone]?.credits ?? afterCredits;
                })();

                return { success: true, taskIds, credits: currentCredits, cost: totalCost, type };
            } catch (error) {
                const refund = totalCost - (taskIds.length * singleCost);
                await refundCredits(user.phone, refund);
                throw new Error(`提交失败: ${error.message} (已退还未提交部分积分)`);
            }
        };

        const taskPromise = executeGenerate();

        if (clientRequestId) {
            idempotencyCache.set(clientRequestId, { promise: taskPromise, timestamp: Date.now() });
            taskPromise.catch(() => idempotencyCache.delete(clientRequestId));
        }

        const result = await taskPromise;
        res.json(result);
    } catch (e) {
        console.error('生成错误:', e.message);
        res.status(e.statusCode || 500).json({ success: false, error: e.message });
    }
});

app.get('/api/result', async (req, res) => {
    try {
        const user = await getAuthUser(req);
        if (!user) return res.status(401).json({ status: 'failed', error: '登录已失效，请重新登录' });

        const { taskId, type, prompt, model, size, ratio, duration, resolution } = req.query;
        if (!taskId) return res.status(400).json({ status: 'failed', error: '缺少 taskId' });

        const response = await fetch(`${GRSAI_BASE_URL}/v1/api/result?id=${taskId}`, {
            headers: { 'Authorization': `Bearer ${GRSAI_API_KEY}` }
        });
        const rawText = await response.text();
        const data = parseGrsaiResponse(rawText);

        if (!data) {
            return res.status(502).json({ status: 'failed', error: `上游响应异常: ${rawText.slice(0, 120)}` });
        }

        if (data.status === 'succeeded') {
            const first = Array.isArray(data.results) ? data.results[0] : data.results;
            const url = (typeof first === 'string' ? first : first?.url) || data.url || data.video_url || data.image;
            if (!url) {
                return res.json({ status: 'failed', error: '上游未返回图片/视频链接' });
            }

            const isVid = type === 'video' || VIDEO_MODELS.includes(model) || /\.(mp4|webm|mov)(\?|$)/i.test(url);
            const finalType = isVid ? 'video' : 'image';

            try {
                await recordHistory(user.phone, {
                    taskId, prompt, model, type: finalType, url, size, ratio, duration, resolution
                });
            } catch (histErr) {
                console.error('写入历史记录失败（不影响结果返回）:', histErr.message);
            }

            return res.json({ status: 'succeeded', url, type: finalType });
        } else if (data.status === 'failed' || data.status === 'violation') {
            return res.json({ status: 'failed', error: data.error || '生成失败/违规' });
        } else {
            return res.json({ status: 'running', progress: data.progress || 0 });
        }
    } catch (e) {
        console.error('查询结果失败:', e.message);
        res.status(500).json({ status: 'failed', error: e.message });
    }
});

// ===== 管理后台接口 =====
app.post('/api/admin/verify', (req, res) => {
    const { password } = req.body || {};
    if (password !== ADMIN_PASSWORD) {
        return res.status(401).json({ success: false, error: '管理员信息错误' });
    }
    res.json({ success: true });
});

app.get('/api/admin/users', async (req, res) => {
    try {
        const list = await adminListUsersBasic();
        res.json({ success: true, users: list });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/admin/user/:phone/detail', verifyAdmin, async (req, res) => {
    try {
        const detail = await adminGetUserDetail(req.params.phone);
        if (!detail) return res.status(404).json({ success: false, error: '用户不存在' });
        res.json({ success: true, user: detail });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/user/update', verifyAdmin, async (req, res) => {
    try {
        const { phone, nickname, password, credits } = req.body;
        if (USE_PG) {
            const updates = [];
            const values = [];
            let idx = 1;
            if (nickname?.trim()) { updates.push(`nickname = $${idx++}`); values.push(nickname.trim()); }
            if (password?.trim()) { updates.push(`password = $${idx++}`); values.push(password.trim()); }
            if (credits !== undefined && !isNaN(Number(credits))) { updates.push(`credits = $${idx++}`); values.push(Number(credits)); }
            if (updates.length === 0) return res.json({ success: true });
            values.push(phone);
            const result = await pool.query(`UPDATE users SET ${updates.join(', ')} WHERE phone = $${idx}`, values);
            if (result.rowCount === 0) return res.status(404).json({ success: false, error: '用户不存在' });
        } else {
            const u = jsonUsers[phone];
            if (!u) return res.status(404).json({ success: false, error: '用户不存在' });
            if (nickname?.trim()) u.nickname = nickname.trim();
            if (password?.trim()) u.password = password.trim();
            if (credits !== undefined && !isNaN(Number(credits))) u.credits = Number(credits);
            saveJsonUsers();
        }
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/user/recharge', verifyAdmin, async (req, res) => {
    try {
        const { phone, amount, note } = req.body;
        const delta = Number(amount);
        if (isNaN(delta) || delta === 0) {
            return res.status(400).json({ success: false, error: '请输入有效积分变动值' });
        }
        const finalNote = note || (delta > 0 ? '管理员充值' : '管理员扣减');

        if (USE_PG) {
            const userRes = await pool.query(
                'UPDATE users SET credits = credits + $1 WHERE phone = $2 RETURNING credits',
                [delta, phone]
            );
            if (userRes.rowCount === 0) return res.status(404).json({ success: false, error: '用户不存在' });
            await pool.query(
                'INSERT INTO recharge_history (user_phone, amount, after_credits, note) VALUES ($1, $2, $3, $4)',
                [phone, delta, userRes.rows[0].credits, finalNote]
            );
            return res.json({ success: true, credits: userRes.rows[0].credits });
        } else {
            const u = jsonUsers[phone];
            if (!u) return res.status(404).json({ success: false, error: '用户不存在' });
            u.credits += delta;
            u.rechargeHistory = u.rechargeHistory || [];
            u.rechargeHistory.unshift({
                timestamp: new Date().toISOString(),
                amount: delta,
                afterCredits: u.credits,
                note: finalNote
            });
            if (u.rechargeHistory.length > 50) u.rechargeHistory = u.rechargeHistory.slice(0, 50);
            saveJsonUsers();
            return res.json({ success: true, credits: u.credits });
        }
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.delete('/api/admin/user/:phone', verifyAdmin, async (req, res) => {
    try {
        const { phone } = req.params;
        if (USE_PG) {
            const result = await pool.query('DELETE FROM users WHERE phone = $1', [phone]);
            if (result.rowCount === 0) return res.status(404).json({ success: false, error: '用户不存在' });
        } else {
            if (!jsonUsers[phone]) return res.status(404).json({ success: false, error: '用户不存在' });
            delete jsonUsers[phone];
            saveJsonUsers();
        }
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// ===== 启动与超时配置 =====
async function start() {
    if (USE_PG) {
        try { await initDB(); } catch (e) { console.error('❌ PostgreSQL 初始化失败:', e.message); }
    } else {
        loadJsonUsers();
        console.log('ℹ️ 未检测到 DATABASE_URL，当前使用本地 users.json 文件模式');
    }

    const server = app.listen(PORT, '0.0.0.0', () => {
        console.log(`\n🚀 ===== 天才新星 后端服务已启动 =====`);
        console.log(`📡 主页地址: http://localhost:${PORT}`);
        console.log(`🛠️ 管理后台: http://localhost:${PORT}/admin.html`);
        console.log(`🗄️ 数据模式: ${USE_PG ? 'PostgreSQL (DATABASE_URL)' : '本地 users.json'}`);
        console.log(`================================\n`);
    });

    // 修复 Railway 反向代理场景下的 ERR_CONNECTION_CLOSED
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
    server.requestTimeout = 300000;
}

start();