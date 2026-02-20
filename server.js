const express = require('express');
const http = require('http');
const { Server } = require("socket.io");
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3001;

app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const rooms = {};

function generateId() {
    let id;
    do { id = Math.random().toString(36).substring(2, 6).toUpperCase(); } while (rooms[id]);
    return id;
}

const COLORS = ['red', 'blue', 'green', 'yellow'];
const VALUES = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'skip', 'reverse', 'draw2'];

function createDeck() {
    let deck = [];
    COLORS.forEach(color => {
        deck.push({ color, value: '0', type: 'number' });
        for (let i = 0; i < 2; i++) {
            for (let j = 1; j <= 9; j++) deck.push({ color, value: j.toString(), type: 'number' });
            deck.push({ color, value: 'skip', type: 'action' });
            deck.push({ color, value: 'reverse', type: 'action' });
            deck.push({ color, value: 'draw2', type: 'action' });
        }
    });
    for (let i = 0; i < 4; i++) {
        deck.push({ color: 'black', value: 'wild', type: 'wild' });
        deck.push({ color: 'black', value: 'wild4', type: 'wild' });
    }
    return shuffle(deck);
}

function shuffle(array) {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

function getPublicRooms() {
    return Object.values(rooms).filter(r => r.status === 'waiting').map(r => ({
        id: r.id,
        host: r.players[0]?.name || 'Unknown',
        count: r.players.length,
        max: r.maxPlayers
    }));
}

function broadcastRooms() {
    io.emit('roomListUpdate', getPublicRooms());
}

function launchGame(roomId) {
    const room = rooms[roomId];
    if (!room || room.status !== 'waiting') return;

    const slots = room.maxPlayers - room.players.length;
    const botNames = ["Alpha", "Beta", "Gamma", "Delta", "Omega", "Zeta"];
    for (let i = 0; i < slots; i++) {
        room.players.push({
            id: `bot-${i}`,
            name: botNames[i % botNames.length],
            isBot: true,
            hand: [],
            socketId: null
        });
    }
    
    const deck = createDeck();
    let top = deck.pop();
    while(top.color === 'black') { deck.unshift(top); shuffle(deck); top = deck.pop(); }
    
    room.gameState = {
        deck, discardPile: [top], currentPlayerIndex: 0, direction: 1, currentColor: top.color, gameActive: true
    };
    room.status = 'playing';
    room.players.forEach(p => { for(let k=0; k<7; k++) p.hand.push(deck.pop()); });
    
    io.to(roomId).emit('gameStart', getSafeState(room));
    
    if (room.players[0].isBot) setTimeout(() => botTurn(roomId), 1500);
}

io.on('connection', (socket) => {
    console.log(`[+] ${socket.id} connected`);
    socket.emit('roomListUpdate', getPublicRooms());

    socket.on('createRoom', ({ hostName, maxPlayers }) => {
        const roomId = generateId();
        rooms[roomId] = {
            id: roomId,
            players: [],
            maxPlayers: parseInt(maxPlayers) || 4,
            status: 'waiting',
            gameState: null
        };
        socket.join(roomId);
        rooms[roomId].players.push({
            id: socket.id,
            name: hostName,
            isBot: false,
            hand: [],
            socketId: socket.id
        });
        socket.emit('roomCreated', { roomId, isHost: true });
        io.to(roomId).emit('updateLobby', rooms[roomId].players);
        broadcastRooms();
    });

    socket.on('joinRoom', ({ roomId, playerName }) => {
        const room = rooms[roomId];
        if (!room) return socket.emit('error', 'Комната не найдена');
        if (room.status !== 'waiting') return socket.emit('error', 'Игра уже началась');
        if (room.players.length >= room.maxPlayers) return socket.emit('error', 'Комната полная');
        
        socket.join(roomId);
        room.players.push({
            id: socket.id,
            name: playerName,
            isBot: false,
            hand: [],
            socketId: socket.id
        });
        
        socket.emit('roomJoined', { roomId, isHost: false });
        io.to(roomId).emit('updateLobby', room.players);
        broadcastRooms();

        if (room.players.length === room.maxPlayers) {
            setTimeout(() => launchGame(roomId), 1000);
        }
    });

    socket.on('startGame', ({ roomId }) => launchGame(roomId));

    socket.on('chatMessage', ({ roomId, text }) => {
        const room = rooms[roomId];
        if(room) {
            const player = room.players.find(p => p.id === socket.id);
            if(player && text.trim() !== "") {
                io.to(roomId).emit('chatMessage', { name: player.name, text: text });
            }
        }
    });

    socket.on('sendEmoji', ({ roomId, emoji }) => {
        const room = rooms[roomId];
        if(room) io.to(roomId).emit('receiveEmoji', { senderId: socket.id, emoji });
    });

    socket.on('gameAction', ({ roomId, type, data }) => {
        const room = rooms[roomId];
        if (!room || !room.gameState?.gameActive) return;
        const pIdx = room.gameState.currentPlayerIndex;
        const player = room.players[pIdx];
        
        if (!player.isBot && player.socketId !== socket.id) return;
        
        if (type === 'play') {
            const card = player.hand[data.cardIndex];
            if (!card) return;
            const top = room.gameState.discardPile[room.gameState.discardPile.length-1];
            const ok = card.color === 'black' || card.color === room.gameState.currentColor || card.value === top.value;
            if (!ok) return;
            
            player.hand.splice(data.cardIndex, 1);
            room.gameState.discardPile.push(card);
            let skip = false;
            
            if (card.color === 'black') {
                room.gameState.currentColor = data.colorChoice;
                if (card.value === 'wild4') {
                    const nextIdx = getNextIdx(pIdx, room.gameState.direction, room.players.length);
                    room.players[nextIdx].hand.push(deckPop(room), deckPop(room), deckPop(room), deckPop(room));
                    skip = true;
                }
            } else { room.gameState.currentColor = card.color; }
            
            if (card.value === 'skip') skip = true;
            if (card.value === 'reverse') { if(room.players.length===2) skip=true; else room.gameState.direction*=-1; }
            if (card.value === 'draw2') { 
                const nextIdx = getNextIdx(pIdx, room.gameState.direction, room.players.length);
                room.players[nextIdx].hand.push(deckPop(room), deckPop(room)); skip=true; 
            }
            
            if (player.hand.length === 1) io.to(roomId).emit('unoAlert', player.name);
            io.to(roomId).emit('updateGame', getSafeState(room));
            
            if (player.hand.length === 0) {
                io.to(roomId).emit('gameOver', { winner: player, players: room.players }); 
                delete rooms[roomId]; 
                broadcastRooms();
            } else { nextTurn(room, skip); }
        } else if (type === 'draw') {
            const c = deckPop(room);
            if (c) {
                player.hand.push(c);
                io.to(roomId).emit('updateGame', getSafeState(room));
                const top = room.gameState.discardPile[room.gameState.discardPile.length-1];
                const playable = c.color === 'black' || c.color === room.gameState.currentColor || c.value === top.value;
                if (!playable) setTimeout(() => nextTurn(room, false), 1000);
            }
        }
    });

    socket.on('disconnect', () => {
        Object.values(rooms).forEach(r => {
            const idx = r.players.findIndex(p => p.socketId === socket.id);
            if (idx !== -1) {
                r.players.splice(idx, 1);
                if (r.players.length === 0) { delete rooms[r.id]; broadcastRooms(); }
                else io.to(r.id).emit('updateLobby', r.players);
            }
        });
    });
});

function getSafeState(room) {
    return {
        players: room.players.map(p => ({ id: p.id, name: p.name, isBot: p.isBot, handCount: p.hand.length, hand: p.hand })),
        discardPile: room.gameState.discardPile, currentPlayerIndex: room.gameState.currentPlayerIndex,
        direction: room.gameState.direction, currentColor: room.gameState.currentColor
    };
}
function deckPop(room) {
    if (room.gameState.deck.length === 0) {
        const top = room.gameState.discardPile.pop();
        room.gameState.deck = shuffle(room.gameState.discardPile);
        room.gameState.discardPile = [top];
    } return room.gameState.deck.pop();
}
function getNextIdx(curr, dir, max) {
    let i = curr + dir; if (i < 0) return max - 1; if (i >= max) return 0; return i;
}
function nextTurn(room, skip) {
    if (skip) room.gameState.currentPlayerIndex = getNextIdx(room.gameState.currentPlayerIndex, room.gameState.direction, room.players.length);
    room.gameState.currentPlayerIndex = getNextIdx(room.gameState.currentPlayerIndex, room.gameState.direction, room.players.length);
    io.to(room.id).emit('updateGame', getSafeState(room));
    if (room.players[room.gameState.currentPlayerIndex].isBot) setTimeout(() => botTurn(room.id), 1500);
}
function botTurn(roomId) {
    const room = rooms[roomId]; if(!room) return;
    const bot = room.players[room.gameState.currentPlayerIndex];
    const top = room.gameState.discardPile[room.gameState.discardPile.length-1];
    const playable = bot.hand.filter(c => c.color === 'black' || c.color === room.gameState.currentColor || c.value === top.value);
    if (playable.length > 0) {
        let card = playable.find(c => c.color !== 'black') || playable[0];
        const idx = bot.hand.indexOf(card);
        let colorChoice = 'red';
        if (card.color === 'black') {
            const counts = { red:0, blue:0, green:0, yellow:0 };
            bot.hand.forEach(c => { if(c.color !== 'black') counts[c.color]++; });
            colorChoice = Object.keys(counts).reduce((a, b) => counts[a] > counts[b] ? a : b);
        } else { colorChoice = card.color; }
        bot.hand.splice(idx, 1); room.gameState.discardPile.push(card); room.gameState.currentColor = colorChoice;
        let skip = false;
        if (card.value === 'skip') skip = true;
        if (card.value === 'reverse') { if(room.players.length===2) skip=true; else room.gameState.direction*=-1; }
        if (card.value === 'draw2') { const n = getNextIdx(room.gameState.currentPlayerIndex, room.gameState.direction, room.players.length); room.players[n].hand.push(deckPop(room), deckPop(room)); skip=true; }
        if (card.value === 'wild4') { const n = getNextIdx(room.gameState.currentPlayerIndex, room.gameState.direction, room.players.length); room.players[n].hand.push(deckPop(room), deckPop(room), deckPop(room), deckPop(room)); skip=true; }
        if (bot.hand.length === 1) io.to(roomId).emit('unoAlert', bot.name);
        io.to(roomId).emit('updateGame', getSafeState(room));
        if (bot.hand.length === 0) { io.to(roomId).emit('gameOver', { winner: bot, players: room.players }); delete rooms[roomId]; broadcastRooms(); }
        else { nextTurn(room, skip); }
    } else {
        const c = deckPop(room); if(c) { bot.hand.push(c); io.to(roomId).emit('updateGame', getSafeState(room)); setTimeout(() => nextTurn(room, false), 1000); }
    }
}

server.listen(PORT, () => {
    console.log(`>>> SERVER CHAT EDITION: http://localhost:${PORT} <<<`);
});
