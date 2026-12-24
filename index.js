const express = require('express');
const { ethers } = require('ethers');
const cors = require('cors');
const { MongoClient, ServerApiVersion } = require('mongodb');
const { OAuth2Client } = require('google-auth-library');
const app = express();

app.use(cors());
app.set('trust proxy', 1);
app.use(express.json());

const RPC_URL = "https://flare-api.flare.network/ext/C/rpc";
const TOKEN_ADDRESS = "0x9aa42de5ec6f3b3bbf252bf8ac81acb338d888b7";
const PRIVATE_KEY = process.env.PRIVATE_KEY;
const MONGODB_URI = process.env.MONGODB_URI;

const GOOGLE_CLIENT_ID = "53876794554-8tdrpeeopmkmmv8tuicav3gev3724fd8.apps.googleusercontent.com";
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

// 接続オプションを追加して安定性を向上
const client = new MongoClient(MONGODB_URI, {
    serverApi: {
        version: ServerApiVersion.v1,
        strict: true,
        deprecationErrors: true,
    }
});

let db;
async function connectDB() {
    await client.connect();
    db = client.db('ganjaflare');
    // 1日につき、Googleアカウントごと・ウォレットごとに1回だけ
    await db.collection('claims').createIndex({ day: 1, sub: 1 }, { unique: true });
    await db.collection('claims').createIndex({ day: 1, wallet: 1 }, { unique: true });
    console.log("Connected to MongoDB!");
}

const ABI = ["function transfer(address to, uint256 amount) public returns (bool)"];
const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
const wallet = new ethers.Wallet(PRIVATE_KEY, provider);
const contract = new ethers.Contract(TOKEN_ADDRESS, ABI, wallet);

// 送金は1件ずつ順番に送る(nonceの衝突を防ぐ)
let queue = Promise.resolve();
function sendReward(to, amount) {
    const p = queue.then(() => contract.transfer(to, ethers.utils.parseUnits(amount.toString(), 18)));
    queue = p.catch(() => {});
    return p;
}

// ブロック一覧はRenderのEnvironmentで設定する(カンマ区切り)
const list = (name) => (process.env[name] || "").split(",").map(v => v.trim().toLowerCase()).filter(Boolean);
const BLOCKED_IPS = list("BLOCKED_IPS");         // 前方一致
const BLOCKED_EMAILS = list("BLOCKED_EMAILS");
const BLOCKED_WALLETS = list("BLOCKED_WALLETS");

async function isBlocked(ip, user, address) {
    if (BLOCKED_EMAILS.includes(user.email.toLowerCase())) return true;
    if (BLOCKED_WALLETS.includes(address.toLowerCase())) return true;
    if (!BLOCKED_IPS.length) return false;
    if (BLOCKED_IPS.some(p => ip.startsWith(p))) return true;
    // 過去にブロック対象のIPから使われたアカウント・ウォレットは、回線を変えても止める
    const seen = await db.collection('claims').findOne({
        $and: [
            { $or: [{ sub: user.sub }, { wallet: ethers.utils.getAddress(address) }] },
            { $or: BLOCKED_IPS.map(p => ({ ip: { $regex: "^" + p.replace(/\./g, "\\.") } })) }
        ]
    });
    return !!seen;
}

// 新品ウォレット(FLRゼロ・送信ゼロ)かどうか。使い捨てウォレット対策
async function isFreshWallet(address) {
    const [balance, nonce] = await Promise.all([
        provider.getBalance(address),
        provider.getTransactionCount(address)
    ]);
    return balance.isZero() && nonce === 0;
}

// 管理者だけが見るDiscordチャンネルへの通知
const ALERT_WEBHOOK = process.env.DISCORD_ALERT_WEBHOOK;
const alerted = new Set(); // 同じ相手の連打は1日1回だけ通知

function sendAlert(title, ip, user, address, extra = "") {
    if (!ALERT_WEBHOOK) return;
    const key = [title, user.sub, address, new Date().toISOString().slice(0, 10)].join("|");
    if (alerted.has(key)) return;
    alerted.add(key);
    fetch(ALERT_WEBHOOK, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            content: `${title}\nIP: ${ip}\nウォレット: ${address}\nメール: ${user.email}${extra}`,
            allowed_mentions: { parse: [] }
        })
    })
        .then(r => { if (!r.ok) console.error("Alert failed:", r.status); })
        .catch(e => console.error("Alert failed:", e.message));
}

app.post('/', async (req, res) => {
    const { walletAddress, idToken } = req.body || {};
    if (typeof walletAddress !== 'string' || !ethers.utils.isAddress(walletAddress)) {
        return res.status(400).json({ error: "Invalid wallet address" });
    }
    if (typeof idToken !== 'string') return res.status(401).json({ error: "Please reload and sign in again" });

    // Googleが発行した本物のトークンかをサーバーで検証する
    let user;
    try {
        const ticket = await googleClient.verifyIdToken({ idToken, audience: GOOGLE_CLIENT_ID });
        user = ticket.getPayload();
    } catch (e) {
        return res.status(401).json({ error: "Please reload and sign in again" });
    }
    if (!user.email_verified) return res.status(401).json({ error: "Email is not verified" });

    const ip = req.headers['cf-connecting-ip'] || req.ip;
    try {
        if (await isBlocked(ip, user, walletAddress)) {
            console.log("[BLOCKED]", ip, user.email, walletAddress);
            sendAlert("🚫 ブラックリストがロトを引きました", ip, user, walletAddress);
            return res.status(403).json({ error: "This account is not eligible to play." });
        }
    } catch (error) {
        console.error("Block check error:", error);
        return res.status(500).json({ error: "Server error" });
    }

    // 新品ウォレットは対象外。弾いても「本日分」は使わないので、FLRを入れれば同じ日に遊べる
    try {
        if (await isFreshWallet(walletAddress)) {
            console.log("[FRESH WALLET]", ip, user.email, walletAddress);
            return res.status(403).json({ error: "This wallet is brand new (no FLR and no transactions). To prevent abuse, please add a small amount of FLR to it and try again." });
        }
    } catch (error) {
        console.error("Wallet check error:", error);
        return res.status(500).json({ error: "Server error. Please try again." });
    }

    const now = new Date();
    const lastReset = new Date(now);
    lastReset.setUTCHours(12, 0, 0, 0);
    if (now.getUTCHours() < 12) lastReset.setUTCDate(lastReset.getUTCDate() - 1);

    const rand = Math.random();
    let tier = "No Luck";
    let amount = 0;

    if (rand < 0.001) { tier = "Mythic"; amount = 2000; }          // 0.1%
    else if (rand < 0.010) { tier = "Legendary"; amount = 500; }  // 0.9%
    else if (rand < 0.050) { tier = "Epic"; amount = 100; }       // 4.0%
    else if (rand < 0.285) { tier = "Rare"; amount = 30; }        // 23.5%
    else if (rand < 0.685) { tier = "Common"; amount = 10; }      // 40.0%

    const claim = {
        day: lastReset.toISOString(),
        sub: user.sub,
        email: user.email,
        wallet: ethers.utils.getAddress(walletAddress),
        ip,
        tier, amount,
        status: amount > 0 ? "pending" : "done",
        txHash: null,
        createdAt: now
    };

    try {
        // 送金より先に「本日分」を確保する。同時リクエストは1件しか通らない
        const { insertedId } = await db.collection('claims').insertOne(claim);

        if (amount > 0) {
            try {
                const tx = await sendReward(claim.wallet, amount);
                claim.txHash = tx.hash;
                await db.collection('claims').updateOne({ _id: insertedId }, { $set: { status: "done", txHash: tx.hash } });
            } catch (e) {
                await db.collection('claims').updateOne({ _id: insertedId }, { $set: { status: "failed" } });
                sendAlert("⚠️ 送金に失敗しました", ip, user, claim.wallet, `\n当選: ${tier} (${amount} GANJA)`);
                throw e;
            }
        }
        res.json({ tier, amount, txHash: claim.txHash });
    } catch (error) {
        if (error.code === 11000) return res.status(403).json({ error: "You've already played today!" });
        console.error("Lotto Error:", error);
        res.status(500).json({ error: "Server error" });
    }
});

connectDB()
    .then(() => app.listen(process.env.PORT || 3000, () => console.log("Server running")))
    .catch(err => { console.error("MongoDB Connection Error:", err); process.exit(1); });
