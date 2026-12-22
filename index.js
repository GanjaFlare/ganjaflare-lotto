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
        ip: req.headers['cf-connecting-ip'] || req.ip,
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
