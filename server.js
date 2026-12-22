const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || 'sk_test_95d8892c1cd4784eed4fc4d8ebaecccaa4e57b88';
const OWNER_PASSWORD = process.env.OWNER_PASSWORD || 'change-this-password';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const users = {
  "Player1": { password: "123456", balance: 2900.00, role: "player" },
  "owner": { password: OWNER_PASSWORD, balance: 5000000.00, role: "admin" }
};

const MIN_DAILY_PROFIT_TARGET = 100000.00;
let houseBankroll = 100000.00;
let dailyStats = { dateKey: getTodayKey(), betsIn: 0, paidOut: 0 };

function getTodayKey() {
  return new Date().toISOString().slice(0, 10);
}

function getNetProfitToday() {
  const today = getTodayKey();
  if (dailyStats.dateKey !== today) {
    dailyStats = { dateKey: today, betsIn: 0, paidOut: 0 };
  }
  return dailyStats.betsIn - dailyStats.paidOut;
}

function recordBetIntoPool(amt) {
  houseBankroll += amt;
  dailyStats.betsIn += amt;
}

function calculateAllowedPayout(requestedWin) {
  getNetProfitToday();
  return Math.max(0, Math.min(requestedWin, houseBankroll));
}

function commitPayout(allowedWin) {
  houseBankroll = Math.max(0, houseBankroll - allowedWin);
  dailyStats.paidOut += allowedWin;
}

let gameState = 'IDLE';
let currentMultiplier = 1.00;
let crashPoint = 1.00;

app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, gameState, currentMultiplier });
});

app.get('/api/admin/stats', (req, res) => {
  const adminUsername = req.query.adminUsername || req.headers['x-admin-user'];
  const admin = users[adminUsername];
  if (!admin || admin.role !== 'admin') {
    return res.status(403).json({ success: false, message: 'Unauthorized: Admin access required' });
  }
  res.json({
    success: true,
    houseBankroll,
    netProfitToday: getNetProfitToday(),
    minDailyProfitTarget: MIN_DAILY_PROFIT_TARGET,
    dailyStats,
    userCount: Object.keys(users).length
  });
});

app.post('/api/register', (req, res) => {
  const { username, password, email, phone } = req.body;
  if (!username || !password) {
    return res.status(400).json({ success: false, message: 'Missing required fields' });
  }
  if (users[username]) {
    return res.status(400).json({ success: false, message: 'Username already exists' });
  }

  users[username] = {
    password,
    balance: 2900.00,
    email,
    phone,
    role: "player"
  };

  res.json({ success: true, balance: 2900.00 });
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const user = users[username];

  if (!user || user.password !== password) {
    return res.status(400).json({ success: false, message: 'Invalid username or password' });
  }

  res.json({ success: true, balance: user.balance, role: user.role });
});

app.post('/api/admin/create-user', (req, res) => {
  const { adminUsername, username, password, initialBalance } = req.body;
  const admin = users[adminUsername];
  if (!admin || admin.role !== 'admin') {
    return res.status(403).json({ success: false, message: 'Unauthorized: Admin access required' });
  }
  if (users[username]) {
    return res.status(400).json({ success: false, message: 'Username already exists' });
  }

  users[username] = {
    password: password || '123456',
    balance: parseFloat(initialBalance) || 10000.00,
    role: 'player'
  };

  res.json({ success: true, message: `Account ${username} created successfully!` });
});

app.post('/api/verify-deposit', async (req, res) => {
  const { username, reference } = req.body;
  if (!users[username]) {
    return res.status(400).json({ success: false, message: 'User not found' });
  }

  try {
    const response = await fetch(`https://api.paystack.co/transaction/verify/${reference}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` }
    });
    const data = await response.json();

    if (data.status && data.data.status === 'success') {
      const verifiedAmount = data.data.amount / 100;
      users[username].balance += verifiedAmount;
      houseBankroll += verifiedAmount;
      return res.json({ success: true, newBalance: users[username].balance });
    }
    return res.status(400).json({ success: false, message: 'Transaction verification failed or pending' });
  } catch (error) {
    console.error('[FINANCE ERROR]', error);
    res.status(500).json({ success: false, message: 'Server error verifying payment' });
  }
});

app.post('/api/withdraw', (req, res) => {
  const { username, amount, destination } = req.body;
  const user = users[username];
  const withdrawAmt = Number(amount);

  if (!user) return res.status(400).json({ success: false, message: 'User not found' });
  if (!withdrawAmt || withdrawAmt <= 0) return res.status(400).json({ success: false, message: 'Invalid amount' });
  if (user.balance < withdrawAmt) return res.status(400).json({ success: false, message: 'Insufficient balance' });

  user.balance -= withdrawAmt;
  console.log(`[WITHDRAW] ${username} requested ₦${withdrawAmt} to ${destination || 'default bank'}`);
  res.json({ success: true, newBalance: user.balance });
});

function generateServerCrashPoint() {
  let rand = Math.random();
  if (rand < 0.60) return parseFloat((1.01 + Math.pow(Math.random(), 2) * 1.99).toFixed(2));
  if (rand < 0.85) return parseFloat((3.01 + Math.random() * 12.0).toFixed(2));
  if (rand < 0.95) return parseFloat((15.01 + Math.random() * 85.0).toFixed(2));
  return parseFloat((100.01 + Math.random() * 1900.0).toFixed(2));
}

function startServerRound() {
  gameState = 'IDLE';
  currentMultiplier = 1.00;
  io.emit('round_idle', { gameState, message: 'Waiting for next round...' });

  setTimeout(() => {
    gameState = 'RUNNING';
    crashPoint = generateServerCrashPoint();
    io.emit('round_started', { crashPoint });

    const startTime = Date.now();
    const interval = setInterval(() => {
      const elapsed = (Date.now() - startTime) / 1000;
      currentMultiplier = parseFloat((1 + Math.pow(elapsed, 1.65) * 0.15).toFixed(2));

      if (currentMultiplier >= crashPoint) {
        clearInterval(interval);
        gameState = 'CRASHED';
        io.emit('round_crashed', { crashPoint });
        setTimeout(startServerRound, 5000);
      } else {
        io.emit('multiplier_update', { currentMultiplier });
      }
    }, 100);
  }, 5000);
}

io.on('connection', (socket) => {
  socket.emit('sync_state', { gameState, currentMultiplier });

  socket.on('place_bet', (data) => {
    const { username, amount, slotId = 1 } = data;
    const user = users[username];
    const betAmount = Number(amount);

    if (user && gameState === 'IDLE' && betAmount > 0 && user.balance >= betAmount) {
      user.balance -= betAmount;
      recordBetIntoPool(betAmount);
      socket.emit('bet_placed_success', { newBalance: user.balance, slotId });
    } else {
      socket.emit('bet_error', { message: 'Unable to place bet right now.', slotId });
    }
  });

  socket.on('cash_out', (data) => {
    const { username, amount, slotId = 1 } = data;
    const user = users[username];
    const betAmount = Number(amount);

    if (user && gameState === 'RUNNING' && betAmount > 0) {
      const rawWinnings = betAmount * currentMultiplier;
      const winnings = calculateAllowedPayout(rawWinnings);
      commitPayout(winnings);
      user.balance += winnings;
      socket.emit('cashout_success', { winnings, newBalance: user.balance, slotId });
    }
  });
});

startServerRound();

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Skyline Production Backend running on port ${PORT}`);
});
