// ===== GAME VERSION =====
const GAME_VERSION = '1.0.7'; // Increment this when pushing updates

// ===== GAME STATE ======
const gameState = {
  selectedToken: null,
  selectedModel: null,
  gameMode: 'ai', // 'multiplayer' or 'ai'
  gameId: null, // Store game ID from URL
  isHost: true, // True if this player created the game, false if joining
  isFakeGame: false, // True for fake game mode
  aiCount: 0,
  aiSelectedTokens: [], // Store AI token selections from lobby
  players: [],
  gameStarted: false,
  currentPlayerIndex: 0,
  playerTokens: [], // 3D token models on the board
  peer: null, // PeerJS peer
  conn: null, // Primary connection (guest's conn to host; host's most recent conn)
  connections: {}, // Host: peerId -> { conn, playerIndex, token, ready, name }
  myPeerId: null, // My peer ID
  myPlayerIndex: 0, // This client's index in the roster (host = 0)
  opponentPeerId: null, // Opponent's peer ID
  opponentReady: false, // Track if opponent is ready
  opponentToken: null, // Track opponent's selected token
  opponentModel: null, // Track opponent's selected model
  maxPlayers: 2, // Lobby cap set by host (includes host)
  lobbyRoster: [], // Shared roster: [{ peerId, name, token, ready }] in join order
  lobbyFull: false, // Set when host rejects us because lobby is full
  calls: {}, // peerId -> MediaConnection (mesh video calls)
  inCall: false,
  callActive: false, // A call session exists (someone started it)
  callMembers: [], // [{peerId, name}] - players who joined the call
  localStream: null,
  localStreamPromise: null
};

// Turn completion flag to prevent multiple rolls
window.turnCompleting = false;
window.aiRollScheduled = false;
window.diceProcessed = false;

// Flag to prevent multiple game over overlays
window.gameOverShown = false;

// ===== PEERJS CONNECTION =====
function connectPeer(retryCount = 0, maxRetries = 5) {
  if (gameState.peer) return; // Already connected

  console.log('Initializing PeerJS...');

  if (gameState.isHost) {
    // Host: create peer with game ID
    const peer = new Peer(gameState.gameId, {
      debug: 1,
      config: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
          { urls: 'stun:stun2.l.google.com:19302' },
          { urls: 'stun:stun3.l.google.com:19302' },
          { urls: 'stun:stun4.l.google.com:19302' }
        ]
      }
    });
    gameState.peer = peer;
    
    peer.on('open', (id) => {
      console.log('Host peer opened with ID:', id);
      gameState.myPeerId = id;
      document.getElementById('lobbyIdDisplay').textContent = id;
      document.getElementById('connectionStatus').textContent = 'Lobby ready! Share code with opponent.';
      document.getElementById('lobbyInfoPanel').classList.remove('hidden');
      console.log('Host lobby is now ready for connections');
    });

    peer.on('connection', (connection) => {
      console.log('Incoming connection from:', connection.peer);

      // Enforce lobby cap (maxPlayers includes the host)
      const guestCount = Object.keys(gameState.connections).length;
      if (guestCount >= gameState.maxPlayers - 1) {
        console.log('Lobby full, rejecting connection from', connection.peer);
        connection.on('open', () => {
          connection.send({ type: 'LOBBY_FULL', maxPlayers: gameState.maxPlayers });
          setTimeout(() => connection.close(), 800);
        });
        return;
      }

      const playerIndex = guestCount + 1;
      const slot = {
        conn: connection,
        playerIndex,
        token: null,
        model: null,
        ready: false,
        name: `Player ${playerIndex + 1}`
      };
      gameState.connections[connection.peer] = slot;
      gameState.conn = connection;
      gameState.opponentPeerId = connection.peer;

      // Ensure host roster entry exists
      if (!gameState.lobbyRoster[0]) {
        gameState.lobbyRoster[0] = {
          peerId: 'host',
          name: 'Player 1',
          token: gameState.selectedToken,
          ready: true
        };
      }

      connection.on('open', () => {
        document.getElementById('connectionStatus').textContent = `${slot.name} connected!`;
        // A guest in the lobby means multiplayer - even if AI opponents were
        // added while the host was still solo
        gameState.gameMode = 'multiplayer';
        gameState.lobbyRoster[playerIndex] = {
          peerId: connection.peer,
          name: slot.name,
          token: null,
          ready: false
        };
        sendLobbyState();
        renderLobbyRoster();
        updateStartButton();
        // If a call is active, let the new player see the Join Call button
        if (gameState.callActive) {
          sendToAll({ type: 'CALL_STATE', members: gameState.callMembers });
        }
      });

      connection.on('data', (data) => {
        console.log(`Received message from ${connection.peer}:`, data);
        handleNetworkMessage(data, playerIndex);
      });

      connection.on('close', () => {
        console.log('Connection closed:', connection.peer);
        if (gameState.connections[connection.peer]) {
          removeLobbySlot(connection.peer);
          document.getElementById('connectionStatus').textContent = 'Opponent disconnected';
        }
      });

      connection.on('error', (err) => {
        console.error('Connection error:', err);
      });
    });

    peer.on('error', (err) => {
      console.error('PeerJS error:', err);
      const connectionStatus = document.getElementById('connectionStatus');
      if (connectionStatus) {
        if (err.type === 'peer-unavailable') {
          // Lobby ID already taken on PeerJS cloud - generate a new one and retry
          if (retryCount < maxRetries) {
            console.log('Game ID taken, generating a new one...');
            generateUniqueGameId(retryCount + 1);
          } else {
            connectionStatus.textContent = 'Error: Could not register lobby. Please refresh.';
          }
        } else if (err.type === 'network') {
          connectionStatus.textContent = 'Error: Network connection failed. Check your internet.';
        } else if (err.type === 'server-error') {
          connectionStatus.textContent = 'Error: Server error. Please try again.';
        } else {
          connectionStatus.textContent = 'Error: ' + err.type;
        }
      }
    });

    // Handle incoming video calls (group mesh call)
    peer.on('call', handleIncomingCall);
  } else {
    // Guest: create peer with null ID (auto-generated), then connect to host
    const peer = new Peer(null, {
      debug: 1,
      config: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
          { urls: 'stun:stun2.l.google.com:19302' },
          { urls: 'stun:stun3.l.google.com:19302' },
          { urls: 'stun:stun4.l.google.com:19302' }
        ]
      }
    });
    gameState.peer = peer;
    
    // Keep retrying the host connection until it opens, the lobby reports
    // full, or ~3 minutes pass. Fixes joins failing when the host's PeerJS
    // peer wasn't registered yet.
    let guestRetryTimer = null;
    let guestRetryCount = 0;
    const GUEST_MAX_RETRIES = 60; // ~3 minutes at 3s intervals

    function attemptHostConnect() {
      if (gameState.lobbyFull || gameState.gameStarted) return;
      if (guestRetryTimer) return; // retry already scheduled
      if (gameState.conn && gameState.conn.open) return;

      console.log('Attempting to connect to host:', gameState.gameId);
      const conn = gameState.peer.connect(gameState.gameId);
      gameState.conn = conn;
      setupConnectionHandlers();

      let opened = false;
      conn.on('open', () => {
        opened = true;
        guestRetryCount = 0;
        if (guestRetryTimer) { clearTimeout(guestRetryTimer); guestRetryTimer = null; }
        console.log('Successfully connected to host');
        document.getElementById('connectionStatus').textContent = 'Connected to host!';
        // Re-send token if one was picked before the connection finished opening
        if (gameState.selectedToken) sendTokenSelected();
      });

      const scheduleRetry = () => {
        if (opened || gameState.lobbyFull || gameState.gameStarted) return;
        if (guestRetryCount >= GUEST_MAX_RETRIES) {
          document.getElementById('connectionStatus').textContent = 'Could not reach host. Check the lobby code and try again.';
          return;
        }
        guestRetryCount++;
        document.getElementById('connectionStatus').textContent = `Connecting to host... (attempt ${guestRetryCount})`;
        guestRetryTimer = setTimeout(() => {
          guestRetryTimer = null;
          attemptHostConnect();
        }, 3000);
      };

      conn.on('error', (err) => {
        console.error('Connection error:', err);
        scheduleRetry();
      });
      conn.on('close', () => {
        if (!opened) scheduleRetry();
      });
    }

    peer.on('open', (id) => {
      console.log('Guest peer opened with ID:', id);
      gameState.myPeerId = id;
      attemptHostConnect();
    });

    peer.on('error', (err) => {
      console.error('PeerJS error:', err);
      const connectionStatus = document.getElementById('connectionStatus');
      if (connectionStatus) {
        if (err.type === 'network') {
          connectionStatus.textContent = 'Error: Network connection failed. Check your internet.';
        } else if (err.type === 'server-error') {
          connectionStatus.textContent = 'Error: Server error. Please try again.';
        } else if (err.type !== 'peer-unavailable') {
          connectionStatus.textContent = 'Error: ' + err.type;
        }
      }
    });

    // Handle incoming video calls (group mesh call)
    peer.on('call', handleIncomingCall);
  }
}

function setupConnectionHandlers() {
  if (!gameState.conn) return;
  
  gameState.conn.on('data', (data) => {
    console.log('Received message:', data);
    handleNetworkMessage(data);
  });
  
  gameState.conn.on('close', () => {
    console.log('Connection closed');
    document.getElementById('connectionStatus').textContent = 'Opponent disconnected';
  });
  
  gameState.conn.on('error', (err) => {
    console.error('Connection error:', err);
  });
}

function handleNetworkMessage(data, senderIndex = null) {
  switch (data.type) {
    case 'CALL_STATE': {
      // Host broadcast the current call member list - everyone syncs buttons/tiles
      setCallMembers(data.members || []);
      break;
    }

    case 'JOIN_CALL':
      // A guest asked to join (or start) the call - host adds them and rebroadcasts
      if (gameState.isHost && senderIndex !== null) {
        const entry = Object.entries(gameState.connections)
          .find(([, slot]) => slot && slot.playerIndex === senderIndex);
        if (entry) {
          addCallMember(entry[0], (entry[1] && entry[1].name) || `Player ${senderIndex + 1}`);
          syncCallMembership(); // host must initiate its half of new mesh legs too
          broadcastCallState();
        }
      }
      break;

    case 'LEAVE_CALL':
      // A guest left the call - host removes them and rebroadcasts
      if (gameState.isHost && senderIndex !== null) {
        const entry = Object.entries(gameState.connections)
          .find(([, slot]) => slot && slot.playerIndex === senderIndex);
        if (entry) {
          removeCallMember(entry[0]);
          syncCallMembership();
          broadcastCallState();
        }
      }
      break;

    case 'GAME_STATE':
      // Guest receives initial game state from host
      console.log('Received game state from host');
      // Store host's token and model
      if (data.hostToken) {
        gameState.opponentToken = data.hostToken;
      }
      if (data.hostModel) {
        gameState.opponentModel = data.hostModel;
      }
      // Update host's token in the existing hostPlayer div
      if (data.players && data.players.length > 0) {
        data.players.forEach(player => {
          if (player.id === 0) {
            // Update host token in hostPlayer div
            const hostTokenImg = document.getElementById('hostToken');
            const hostTokenEmoji = document.getElementById('hostTokenEmoji');
            if (hostTokenImg && hostTokenEmoji && player.token) {
              const tokenImageMap = {
                'Bentley': 'bentley',
                'Helicopter': 'helicopter',
                'TopHat': 'top_hat',
                'Shoe': 'shoe',
                'Cheeseburger': 'burger',
                'CoffeeCup': 'coffee',
                'Football': 'football',
                'WhiteGirlIdle': 'whitegirlmodel'
              };
              const tokenImage = tokenImageMap[player.token] || 'burger';
              hostTokenImg.src = `tokenimages/${tokenImage}.png`;
              hostTokenImg.style.display = 'block';
              hostTokenEmoji.style.display = 'none';
            }
          }
        });
      }
      // Add guest to their own lobby
      addPlayerToLobby(gameState.myPeerId, 'You', null);
      updateStartButton();
      break;
      
    case 'TOKEN_SELECTED':
      // Host received a guest's token selection - update roster and rebroadcast
      if (gameState.isHost && senderIndex !== null && senderIndex > 0) {
        const slot = Object.values(gameState.connections).find(s => s.playerIndex === senderIndex);
        if (slot) slot.token = data.token;
        if (gameState.lobbyRoster[senderIndex]) gameState.lobbyRoster[senderIndex].token = data.token;
        sendLobbyState();
        renderLobbyRoster();
        if (senderIndex === 1) {
          gameState.opponentToken = data.token;
          updateOpponentToken(data.token);
        }
        updateStartButton();
        break;
      }
      // Player received opponent's token selection
      console.log('Opponent selected token:', data.token);
      gameState.opponentToken = data.token; // Store opponent's token
      updateOpponentToken(data.token);
      updateStartButton();
      break;

    case 'PLAYER_READY':
      // Host received a ready message - mark that roster slot ready
      if (gameState.isHost && senderIndex !== null && senderIndex > 0) {
        const slot = Object.values(gameState.connections).find(s => s.playerIndex === senderIndex);
        if (slot) slot.ready = true;
        if (gameState.lobbyRoster[senderIndex]) gameState.lobbyRoster[senderIndex].ready = true;
        sendLobbyState();
        renderLobbyRoster();
        if (senderIndex === 1) gameState.opponentReady = true;
        updateStartButton();
        break;
      }
      // Host receives guest ready message
      console.log('Guest is ready');
      gameState.opponentReady = true;
      updateStartButton();
      break;

    case 'LOBBY_STATE':
      // Guest received the shared lobby roster from the host
      gameState.lobbyRoster = data.roster || [];
      gameState.maxPlayers = data.maxPlayers || 2;
      gameState.myPlayerIndex = gameState.lobbyRoster.findIndex(e => e && e.peerId === gameState.myPeerId);
      if (gameState.myPlayerIndex === -1) gameState.myPlayerIndex = 1;
      // Track the host's token for game start
      if (gameState.lobbyRoster[0] && gameState.lobbyRoster[0].token) {
        gameState.opponentToken = gameState.lobbyRoster[0].token;
      }
      renderLobbyRoster();
      updateStartButton();
      break;

    case 'SPECTATE_MINIGAME':
      // A player started/finished a minigame - no longer needed since we use fullscreen overlay
      // The fullscreen overlay is handled directly by launchAutoPlayCasinoGame
      if (gameState.isHost && senderIndex !== null) {
        eachOpenConn((conn, slot) => {
          if (slot && slot.playerIndex !== senderIndex && conn.open) {
            conn.send(data);
          }
        });
      }
      break;

    case 'LOBBY_FULL':
      // Host rejected us - lobby is at capacity
      console.log('Lobby is full, max players:', data.maxPlayers);
      gameState.lobbyFull = true;
      const fullStatus = document.getElementById('connectionStatus');
      if (fullStatus) {
        fullStatus.textContent = `Lobby is full (${data.maxPlayers} players max)`;
      }
      break;
      
    case 'START_GAME':
      // Start the game
      console.log('Starting game');
      // For guest, build the full player list the host sent (one per lobby member)
      if (!gameState.isHost && Array.isArray(data.players) && data.players.length) {
        gameState.players = data.players.map((rp, i) => {
          const token = rp.token || 'Cheeseburger';
          const p = {
            name: rp.name || `Player ${i + 1}`,
            token: token,
            model: getTokenModel(token),
            isHuman: !rp.isAI,
            isAI: !!rp.isAI,
            position: 0,
            money: 2500,
            isInJail: false,
            jailTurns: 0,
            properties: [],
            getOutOfJailCards: 0,
            peerId: rp.peerId || null
          };
          if (token === 'WhiteGirlIdle') {
            p.walkModel = 'Models/WhiteGirlWalk/Walking.fbx';
          }
          return p;
        });
        // Our seat = roster position of our own peer ID
        const myIdx = gameState.lobbyRoster.findIndex(e => e && e.peerId === gameState.myPeerId);
        gameState.myPlayerIndex = myIdx !== -1 ? myIdx : 1;
        gameState.aiCount = gameState.players.filter(p => p.isAI).length;
        console.log('Guest players from host:', gameState.players.map(p => p.name), 'myIndex:', gameState.myPlayerIndex);

        gameState.gameStarted = true;
        window.gameOverShown = false;
        startGameEndChecker();
        initializeGame();
        break;
      }
      // Fallback: legacy 2-player payload (host + this guest)
      if (!gameState.isHost) {
        // Add host as first player (they go first)
        if (gameState.opponentToken) {
          const hostData = {
            name: 'Player 1',
            token: gameState.opponentToken,
            model: gameState.opponentModel || getTokenModel(gameState.opponentToken),
            isHuman: true,
            isAI: false,
            position: 0,
            money: 2500,
            isInJail: false,
            jailTurns: 0,
            properties: [],
            getOutOfJailCards: 0
          };

          if (gameState.opponentToken === 'WhiteGirlIdle') {
            hostData.walkModel = 'Models/WhiteGirlWalk/Walking.fbx';
          }

          gameState.players = [hostData];
          console.log('Added host as first player:', hostData);
        }

        // Add guest as second player
        const playerData = {
          name: 'Player 2',
          token: gameState.selectedToken,
          model: gameState.selectedModel,
          isHuman: true,
          isAI: false,
          position: 0,
          money: 2500,
          isInJail: false,
          jailTurns: 0,
          properties: [],
          getOutOfJailCards: 0
        };

        // Add walk model for female character
        if (gameState.selectedToken === 'WhiteGirlIdle') {
          playerData.walkModel = 'Models/WhiteGirlWalk/Walking.fbx';
        }

        gameState.players.push(playerData);
        console.log('Added guest as second player:', playerData);

        gameState.gameStarted = true;
        window.gameOverShown = false;
        startGameEndChecker();
        initializeGame();
      }
      break;
      
    case 'PLAYER_ACTION':
      // Handle opponent's action
      handlePlayerAction(data);
      // Host relays the action to every OTHER guest so all clients stay in sync
      if (gameState.isHost && senderIndex !== null) {
        eachOpenConn((conn, slot) => {
          if (slot && slot.playerIndex !== senderIndex && conn.open) {
            conn.send({ ...data, fromPlayerIndex: senderIndex });
          }
        });
      }
      break;

    case 'TURN_CHANGE':
      // Someone's turn ended - apply locally, host rebroadcasts to all guests
      console.log('Turn changed to player:', data.playerIndex);
      gameState.currentPlayerIndex = data.playerIndex;
      updateCurrentPlayerUI();
      // Show/hide + refresh the spectator view for the new active player
      updateSpectatorPanel();
      if (gameState.isHost && senderIndex !== null) {
        sendToAll({ type: 'TURN_CHANGE', playerIndex: data.playerIndex });
      }
      break;

    case 'CHAT_MESSAGE':
      // Received chat message - host relays it to every other guest
      console.log('Received chat message:', data.message);
      const chatSenderName = data.sender || (gameState.isHost ? 'Player 2' : 'Host');
      addChatMessage(chatSenderName, data.message);
      if (gameState.isHost && senderIndex !== null) {
        eachOpenConn((conn, slot) => {
          if (slot && slot.playerIndex !== senderIndex && conn.open) {
            conn.send(data);
          }
        });
      }
      break;
  }
}

function handlePlayerAction(data) {
  console.log('Received player action:', data);

  // Any action from a player counts as activity for the AFK checker
  if (Number.isFinite(data.playerIndex)) {
    markPlayerActivity(data.playerIndex);
  }

  switch (data.action) {
    case 'DICE_ROLL':
      // Opponent rolled dice
      handleOpponentDiceRoll(data);
      break;
    case 'PLAYER_MOVE':
      // Opponent moved
      handleOpponentMove(data);
      break;
    case 'PROPERTY_PURCHASE':
      // Opponent bought property
      handleOpponentPropertyPurchase(data);
      break;
    case 'MONEY_UPDATE':
      // Opponent's money changed
      handleOpponentMoneyUpdate(data);
      break;
    case 'JAIL_STATUS':
      // Opponent's jail status changed
      handleOpponentJailStatus(data);
      break;
    case 'MONEY_SYNC':
      // Opponent sent both players' balances
      handleOpponentMoneySync(data);
      break;
    case 'MOVE_LOG':
      // Remote player logged a move/result line (e.g. casino outcome)
      {
        const idx = actorPlayerIndex(data);
        const pname = idx !== -1 ? gameState.players[idx].name : (data.playerName || 'Player');
        if (data.text) addOpponentMove(pname, data.text);
      }
      break;
    case 'PLAYER_KICKED':
      // A player was kicked for inactivity - remove them locally
      if (Number.isFinite(data.playerIndex)) {
        const kickedPlayer = gameState.players[data.playerIndex];
        if (kickedPlayer && !kickedPlayer.eliminated) {
          eliminatePlayer(kickedPlayer, 'was kicked for being inactive for 180+ seconds (AFK)');
        }
      }
      break;
  }
}

function handleOpponentMoneySync(data) {
  if (!Array.isArray(data.monies)) return;
  // Each client is authoritative for its own balance - never let a remote
  // MONEY_SYNC overwrite our own index with a stale copy (this was reverting
  // casino winnings/bet deductions mid-game).
  const myIdx = Number.isFinite(gameState.myPlayerIndex)
    ? gameState.myPlayerIndex
    : (gameState.isHost ? 0 : 1);
  data.monies.forEach((m, i) => {
    if (i === myIdx) return;
    if (gameState.players[i] && Number.isFinite(m)) {
      gameState.players[i].money = m;
    }
  });
  updatePlayerMoney();
  updatePlayersList();
}

// Resolve which player an incoming action belongs to. Messages carry
// playerIndex; fall back to the legacy 1v1 name lookup if absent.
function actorPlayerIndex(data) {
  if (Number.isFinite(data.playerIndex)) return data.playerIndex;
  const legacyName = gameState.isHost ? 'Player 2' : 'Player 1';
  return gameState.players.findIndex(p => p.name === legacyName);
}

function actorDisplayName(data, fallbackIdx) {
  const idx = actorPlayerIndex(data);
  if (idx !== -1 && gameState.players[idx]) return gameState.players[idx].name;
  return fallbackIdx !== undefined ? `Player ${fallbackIdx + 1}` : 'Player';
}

function handleOpponentDiceRoll(data) {
  console.log('Opponent rolled:', data.dice1, data.dice2, 'Total:', data.total);

  // Add to opponent moves panel
  const opponentName = actorDisplayName(data);
  addAIMove(opponentName, `Rolled ${data.dice1} + ${data.dice2} = ${data.total}`);
  
  // Display opponent's dice roll
  // Show dice animation with the opponent's results
  if (diceLoaded && !isRolling) {
    diceModel1.visible = true;
    diceModel2.visible = true;
    
    // Set dice positions
    diceBody1.position.set(-0.1, 5, 0);
    diceBody2.position.set(0.1, 5, 0);
    
    // Set dice rotations to show the correct numbers
    // This is a simplified version - ideally we'd calculate the exact rotation
    // For now, just show them and hide after delay
    setTimeout(() => {
      diceModel1.visible = false;
      diceModel2.visible = false;
    }, 2000);
  }
}

function handleOpponentMove(data) {
  console.log('Opponent moved to position:', data.position);
  console.log('Current players:', gameState.players.map(p => ({name: p.name, position: p.position})));

  // The acting player's index travels in the message (playerIndex)
  const opponentIndex = actorPlayerIndex(data);

  console.log('Found opponent at index:', opponentIndex);

  if (opponentIndex !== -1) {
    const opponent = gameState.players[opponentIndex];
    const oldPosition = opponent.position;

    console.log(`Opponent ${opponent.name} moving from ${oldPosition} to ${data.position}`);

    // Add to opponent moves panel - be specific about where they moved
    const destTile = boardConfig.find(t => t.position === data.position);
    const fromTile = Number.isFinite(data.from) ? boardConfig.find(t => t.position === data.from) : null;
    const fromLabel = fromTile ? `${fromTile.name} (${data.from})` : (Number.isFinite(data.from) ? `position ${data.from}` : 'start');
    const toLabel = data.tileName || (destTile ? destTile.name : `position ${data.position}`);
    addOpponentMove(opponent.name, `Moved from ${fromLabel} to ${toLabel}`);
    
    // Update opponent's position FIRST
    opponent.position = data.position;
    
    // Animate the movement
    console.log('Starting opponent animation...');
    switchAnimation(opponentIndex, 'walk');
    animatePlayerMovement(opponentIndex, oldPosition, data.position, () => {
      switchAnimation(opponentIndex, 'idle');
      console.log('Opponent movement complete');
      spectatorPlayTileVideos(data.position, opponentIndex);
    }, false);
  } else {
    console.error('Could not find opponent player');
    console.error('Available players:', gameState.players.map(p => p.name));
  }
}

function handleOpponentPropertyPurchase(data) {
  console.log('Opponent bought property:', data.propertyName);
  // Mark the property as owned by the actor so rent works on their tiles
  if (Number.isFinite(data.position)) {
    const opponentIndex = actorPlayerIndex(data);
    if (opponentIndex !== -1) {
      const opponent = gameState.players[opponentIndex];
      if (!opponent.properties) opponent.properties = [];
      if (!opponent.properties.includes(data.position)) {
        opponent.properties.push(data.position);
      }
      updatePropertiesList();
    }
  }
}

function handleOpponentMoneyUpdate(data) {
  console.log('Opponent money changed:', data.money);
  // Update the acting player's money display
  const opponentIndex = actorPlayerIndex(data);
  if (opponentIndex !== -1 && Number.isFinite(data.money)) {
    const oldMoney = gameState.players[opponentIndex].money;
    gameState.players[opponentIndex].money = data.money;
    updatePlayerMoney();

    // Add to opponent moves panel
    const opponentName = gameState.players[opponentIndex].name;
    const diff = data.money - oldMoney;
    if (diff > 0) {
      addOpponentMove(opponentName, `Collected $${diff}`);
    } else if (diff < 0) {
      addOpponentMove(opponentName, `Paid $${Math.abs(diff)}`);
    }
  }
}

function handleOpponentJailStatus(data) {
  console.log('Opponent jail status changed:', data.isInJail);
  // Update the acting player's jail status
  const opponentIndex = actorPlayerIndex(data);
  if (opponentIndex !== -1) {
    gameState.players[opponentIndex].isInJail = data.isInJail;
    gameState.players[opponentIndex].jailTurns = data.jailTurns || 0;

    // Add to opponent moves panel
    const opponentName = gameState.players[opponentIndex].name;
    if (data.isInJail) {
      addOpponentMove(opponentName, 'Sent to Jail');
    }
  }
}

function sendGameState() {
  if (!gameState.conn) return;
  
  gameState.conn.send({
    type: 'GAME_STATE',
    hostToken: gameState.selectedToken,
    hostModel: gameState.selectedModel,
    players: [
      { id: 0, name: 'Host', token: gameState.selectedToken }
    ]
  });
}

function sendTokenSelected() {
  if (!gameState.conn || !gameState.conn.open) return;
  
  gameState.conn.send({
    type: 'TOKEN_SELECTED',
    token: gameState.selectedToken
  });
}

function serializePlayersForNet() {
  return gameState.players.map(p => ({
    name: p.name,
    token: p.token,
    peerId: p.peerId || null,
    isAI: !!p.isAI
  }));
}

function sendStartGame() {
  sendToAll({
    type: 'START_GAME',
    players: serializePlayersForNet()
  });
}

// Build gameState.players from the shared lobby roster (index = roster index,
// which is also each client's myPlayerIndex). Every lobby member is human.
function buildMultiplayerPlayers() {
  const roster = (gameState.lobbyRoster && gameState.lobbyRoster.length)
    ? gameState.lobbyRoster
    : [{ peerId: 'host', name: 'Player 1', token: gameState.selectedToken, ready: true }];

  gameState.players = roster.map((entry, i) => {
    const isSelf = i === 0;
    const token = (isSelf ? (entry.token || gameState.selectedToken) : entry.token) || 'Cheeseburger';
    const p = {
      name: entry.name || `Player ${i + 1}`,
      token: token,
      model: isSelf && gameState.selectedModel ? gameState.selectedModel : getTokenModel(token),
      isHuman: true,
      isAI: false,
      position: 0,
      money: 2500,
      isInJail: false,
      jailTurns: 0,
      properties: [],
      getOutOfJailCards: 0,
      peerId: entry.peerId || null
    };
    if (token === 'WhiteGirlIdle') {
      p.walkModel = 'Models/WhiteGirlWalk/Walking.fbx';
    }
    return p;
  });
  console.log('Multiplayer players built:', gameState.players.map(p => `${p.name}(${p.token})`));
}

function updateOpponentToken(token) {
  // Update opponent's token in lobby
  const playerList = document.getElementById('playerList');
  const tokenImageMap = {
    'Bentley': 'bentley',
    'Helicopter': 'helicopter',
    'TopHat': 'top_hat',
    'Shoe': 'shoe',
    'Cheeseburger': 'burger',
    'CoffeeCup': 'coffee',
    'Football': 'football',
    'WhiteGirlIdle': 'whitegirlmodel'
  };
  const tokenImage = tokenImageMap[token] || 'burger';
  
  // Find opponent player item and update
  const playerItems = playerList.querySelectorAll('.player-item:not(#hostPlayer)');
  if (playerItems.length > 0) {
    const opponentItem = playerItems[0];
    let tokenImg = opponentItem.querySelector('.player-token-img');
    let tokenEmoji = opponentItem.querySelector('.player-token');
    
    if (tokenImg) {
      tokenImg.src = `tokenimages/${tokenImage}.png`;
      tokenImg.style.display = 'block';
    } else if (tokenEmoji) {
      tokenEmoji.remove();
      const newImg = document.createElement('img');
      newImg.className = 'player-token-img';
      newImg.src = `tokenimages/${tokenImage}.png`;
      newImg.alt = token;
      opponentItem.insertBefore(newImg, opponentItem.querySelector('.player-name'));
    }
  }
}

function broadcastToAll(data) {
  if (gameState.conn && gameState.conn.open) {
    gameState.conn.send(data);
  }
}

function addPlayerToLobby(playerId, playerName, token) {
  const playerList = document.getElementById('playerList');
  const tokenImageMap = {
    'Bentley': 'bentley',
    'Helicopter': 'helicopter',
    'TopHat': 'top_hat',
    'Shoe': 'shoe',
    'Cheeseburger': 'burger',
    'CoffeeCup': 'coffee',
    'Football': 'football',
    'WhiteGirlIdle': 'whitegirlmodel'
  };
  
  // Don't add if it's the host (ID 0) - host is already in DOM as #hostPlayer
  if (playerId === 0) {
    console.log('Skipping host (ID 0) - already in DOM');
    return;
  }
  
  // Use the provided ID
  const id = playerId;
  
  // Check if player already exists
  const existingPlayer = document.getElementById(`player-${id}`);
  if (existingPlayer) {
    existingPlayer.remove();
  }
  
  const playerItem = document.createElement('div');
  playerItem.className = 'player-item';
  playerItem.id = `player-${id}`;
  
  // Only show token image if token is selected
  if (token) {
    const tokenImage = tokenImageMap[token] || 'burger';
    playerItem.innerHTML = `
      <img src="tokenimages/${tokenImage}.png" class="player-token-img" alt="${token}">
      <span class="player-name">${playerName}</span>
    `;
  } else {
    // Show placeholder if no token selected
    playerItem.innerHTML = `
      <span class="player-token">?</span>
      <span class="player-name">${playerName}</span>
    `;
  }
  
  playerList.appendChild(playerItem);

  console.log(`Added player to lobby: ${playerName} with token ${token || 'not selected'} (ID: ${id})`);
}

function removePlayerFromLobby(playerId) {
  const playerItem = document.getElementById(`player-${playerId}`);
  if (playerItem) {
    playerItem.remove();
  }
}

// ===== MULTIPLAYER LOBBY: connections, roster, cap =====

function eachOpenConn(fn) {
  if (gameState.isHost) {
    Object.values(gameState.connections).forEach(slot => {
      if (slot.conn && slot.conn.open) fn(slot.conn, slot);
    });
  } else if (gameState.conn && gameState.conn.open) {
    fn(gameState.conn, null);
  }
}

function sendToAll(data) {
  eachOpenConn(conn => conn.send(data));
}

function sendLobbyState() {
  sendToAll({
    type: 'LOBBY_STATE',
    maxPlayers: gameState.maxPlayers,
    roster: gameState.lobbyRoster
  });
}

const TOKEN_IMAGE_MAP = {
  'Bentley': 'bentley',
  'Helicopter': 'helicopter',
  'TopHat': 'top_hat',
  'Shoe': 'shoe',
  'Cheeseburger': 'burger',
  'CoffeeCup': 'coffee',
  'Football': 'football',
  'WhiteGirlIdle': 'whitegirlmodel'
};

// Rebuild the lobby player list from the shared roster (skips static #hostPlayer)
function renderLobbyRoster() {
  const playerList = document.getElementById('playerList');
  if (!playerList) return;

  playerList.querySelectorAll('.player-item:not(#hostPlayer):not(.ai-player)').forEach(el => el.remove());

  gameState.lobbyRoster.forEach((entry, index) => {
    if (!entry || !entry.peerId) return;

    if (index === 0) {
      // Host seat is the static #hostPlayer element - refresh its token
      const hostEl = document.getElementById('hostPlayer');
      if (hostEl && entry.token) {
        let tokenImg = hostEl.querySelector('.player-token-img');
        const tokenEmoji = hostEl.querySelector('.player-token');
        if (tokenEmoji) tokenEmoji.remove();
        if (!tokenImg) {
          tokenImg = document.createElement('img');
          tokenImg.className = 'player-token-img';
          hostEl.insertBefore(tokenImg, hostEl.querySelector('.player-name'));
        }
        tokenImg.src = `tokenimages/${TOKEN_IMAGE_MAP[entry.token] || 'burger'}.png`;
        tokenImg.alt = entry.token;
        tokenImg.style.display = 'block';
      }
      return;
    }

    const isYou = entry.peerId === gameState.myPeerId;
    const displayName = isYou ? `${entry.name} (You)` : entry.name;
    const readyTag = entry.ready ? ' ✓' : '';

    const playerItem = document.createElement('div');
    playerItem.className = 'player-item';
    playerItem.id = `player-${entry.peerId}`;

    if (entry.token) {
      playerItem.innerHTML = `
        <img src="tokenimages/${TOKEN_IMAGE_MAP[entry.token] || 'burger'}.png" class="player-token-img" alt="${entry.token}">
        <span class="player-name">${displayName}${readyTag}</span>
      `;
    } else {
      playerItem.innerHTML = `
        <span class="player-token">?</span>
        <span class="player-name">${displayName}${readyTag}</span>
      `;
    }
    playerList.appendChild(playerItem);
  });
}

function removeLobbySlot(peerId) {
  delete gameState.connections[peerId];
  // Rebuild roster: host first, then remaining guests in join order
  const hostEntry = gameState.lobbyRoster[0] || { peerId: 'host', name: 'Player 1', token: gameState.selectedToken, ready: true };
  const guests = Object.entries(gameState.connections)
    .sort((a, b) => a[1].playerIndex - b[1].playerIndex)
    .map(([pid, slot], i) => {
      slot.playerIndex = i + 1;
      return { peerId: pid, name: slot.name, token: slot.token, ready: slot.ready };
    });
  gameState.lobbyRoster = [hostEntry, ...guests];
  // Last guest left - if only AI opponents remain, go back to local AI mode
  if (guests.length === 0 && gameState.aiCount > 0) {
    gameState.gameMode = 'ai';
  }
  removePlayerFromLobby(peerId);
  sendLobbyState();
  renderLobbyRoster();
}

function sendPlayerAction(action, data) {
  if (!gameState.conn || !gameState.conn.open) return;
  
  gameState.conn.send({
    type: 'player_action',
    action: action,
    data: data
  });
}

function sendGameUpdate(data) {
  if (!gameState.conn || !gameState.conn.open) return;
  
  gameState.conn.send({
    type: 'game_update',
    data: data
  });
}

function handleGameUpdate(data) {
  // Sync game state from server
  console.log('Received game update:', data);
  
  if (data.gameState) {
    // Merge server state with local state
    Object.assign(gameState, data.gameState);
    updatePlayerMoney();
    updatePlayersList();
    updatePropertiesList();
  }
}

// Store animation mixers for each player
const playerAnimations = {};

// High heels walking sound management
let highHeelsWalkSound = null;

function playHighHeelsWalkSound() {
  try {
    // Stop any existing sound first
    stopHighHeelsWalkSound();

    // Create and play the high heels walking sound
    highHeelsWalkSound = new Audio('Sounds/steps-high-heels-beautiful-fashion-shopping-mall-walking-movie-and-tv-sound-effects.mp3');
    highHeelsWalkSound.volume = 0.5;
    highHeelsWalkSound.loop = true; // Loop while walking
    highHeelsWalkSound.play().catch(e => console.warn('Could not play high heels walking sound:', e));
  } catch (e) {
    console.warn('Could not play high heels walking sound:', e);
  }
}

function stopHighHeelsWalkSound() {
  if (highHeelsWalkSound) {
    highHeelsWalkSound.pause();
    highHeelsWalkSound.currentTime = 0;
  }
}

// Token-specific sound management
const tokenSounds = {
  'Bentley': null,
  'Helicopter': null,
  'Football': null,
  'Shoe': null,
  'CoffeeCup': null,
  'Cheeseburger': null,
  'TopHat': null
};

const tokenSoundFiles = {
  'Bentley': 'Sounds/Bently SFX.m4a',
  'Helicopter': 'Sounds/soundreality-helicopter-2-216633.mp3',
  'Football': 'Sounds/dragon-studio-simple-whoosh-02-433006.mp3',
  'Shoe': 'Sounds/sumaga123-shoe-steps-447693.mp3',
  'CoffeeCup': 'Sounds/freesound_community-slurping-coffee-46191.mp3',
  'Cheeseburger': 'Sounds/mixkit-chewing-something-crunchy-2244.wav',
  'TopHat': 'Sounds/soumages-boing-bounce-sound-effect-427577.mp3'
};

// Preload audio files
const preloadedAudio = {};
Object.keys(tokenSoundFiles).forEach(token => {
  const audio = new Audio(tokenSoundFiles[token]);
  audio.load();
  preloadedAudio[token] = audio;
});

function playTokenSound(token) {
  try {
    stopTokenSound(token);

    const soundFile = tokenSoundFiles[token];
    if (!soundFile) return;

    const audio = preloadedAudio[token] || new Audio(soundFile);
    audio.volume = 1.0;
    // Don't loop for football (whoosh), helicopter, and Bentley (car engine)
    if (token !== 'Football' && token !== 'Helicopter' && token !== 'Bentley') {
      audio.loop = true;
    } else {
      audio.loop = false;
    }
    audio.currentTime = 0;
    audio.play().catch(e => console.warn(`Could not play ${token} sound:`, e));
    tokenSounds[token] = audio;
  } catch (e) {
    console.warn(`Could not play ${token} sound:`, e);
  }
}

function stopTokenSound(token) {
  if (tokenSounds[token]) {
    tokenSounds[token].pause();
    tokenSounds[token].currentTime = 0;
  }
}

function stopAllTokenSounds() {
  Object.keys(tokenSounds).forEach(token => stopTokenSound(token));
}

// ===== DOM ELEMENTS =====
const scene = document.querySelector('.scene');
const lobbyOverlay = document.getElementById('lobbyOverlay');
const gameUI = document.getElementById('gameUI');
const tokenOptions = document.querySelectorAll('.token-option');
const aiSection = document.getElementById('aiSection');
const inviteLink = document.getElementById('inviteLink');
const copyBtn = document.getElementById('copyBtn');
const joinCodeInput = document.getElementById('joinCodeInput');
const joinBtn = document.getElementById('joinBtn');
const joinTokenOverlay = document.getElementById('joinTokenOverlay');
const joinTokenGrid = document.getElementById('joinTokenGrid');
const joinTokenCancelBtn = document.getElementById('joinTokenCancelBtn');
const gamesProgressBtn = document.getElementById('gamesProgressBtn');
let gamesProgressOverlay = null;
const gamesProgressCloseBtn = document.getElementById('gamesProgressCloseBtn');
const addAiBtn = document.getElementById('addAiBtn');
const aiCount = document.getElementById('aiCount');
const playerList = document.getElementById('playerList');
const startGameBtn = document.getElementById('startGameBtn');
const hostToken = document.getElementById('hostToken');
const rollDiceBtn = document.getElementById('rollDiceBtn');
const die1 = document.getElementById('die1');
const die2 = document.getElementById('die2');
const playersList = document.getElementById('playersList');
const aiMoves = document.getElementById('aiMoves');
const chatMessages = document.getElementById('chatMessages');
const chatInput = document.getElementById('chatInput');
const sendChatBtn = document.getElementById('sendChatBtn');
const myProperties = document.getElementById('myProperties');
const playerMoney = document.getElementById('playerMoney');
const endTurnBtn = document.getElementById('endTurnBtn');

// ===== BOARD ROTATION FOR THREE.JS =====
let boardRotationZ = 0;
let boardVel = 0;
let isBoardDragging = false;
let lastBoardX = 0;
let boardRaf = null;

function applyBoardRotation() {
  if (board3DGroup) {
    board3DGroup.rotation.z = boardRotationZ;
  }
}

function boardInertia() {
  if (isBoardDragging) return;
  boardVel *= 0.94;
  if (Math.abs(boardVel) < 0.015) {
    boardVel = 0;
    return;
  }
  boardRotationZ += boardVel;
  applyBoardRotation();
  boardRaf = requestAnimationFrame(boardInertia);
}

function startBoardDrag(x) {
  isBoardDragging = true;
  lastBoardX = x;
  boardVel = 0;
  if (boardRaf) cancelAnimationFrame(boardRaf);
}

function moveBoardDrag(x) {
  if (!isBoardDragging) return;
  const dx = x - lastBoardX;
  lastBoardX = x;
  const sens = 0.55;
  boardVel = dx * sens * 0.18;
  boardRotationZ += dx * sens;
  applyBoardRotation();
}

function endBoardDrag() {
  if (!isBoardDragging) return;
  isBoardDragging = false;
  boardRaf = requestAnimationFrame(boardInertia);
}

// Add board rotation controls to the scene
if (scene) {
  scene.addEventListener('mousedown', (e) => {
    e.preventDefault();
    startBoardDrag(e.clientX);
  });
  window.addEventListener('mousemove', (e) => moveBoardDrag(e.clientX));
  window.addEventListener('mouseup', endBoardDrag);

  scene.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) startBoardDrag(e.touches[0].clientX);
  }, { passive: true });

  window.addEventListener('touchmove', (e) => {
    if (!isBoardDragging || e.touches.length !== 1) return;
      moveBoardDrag(e.touches[0].clientX);
    }, { passive: true });

  window.addEventListener('touchend', endBoardDrag);
  window.addEventListener('touchcancel', endBoardDrag);

  // Double-click resets board rotation
  scene.addEventListener('dblclick', () => {
    boardRotationZ = 0;
    boardVel = 0;
    applyBoardRotation();
  });
}

// ===== LOBBY FUNCTIONALITY =====

// Check URL for game ID to detect multiplayer join
function checkGameIdInURL() {
  const urlParams = new URLSearchParams(window.location.search);
  const gameId = urlParams.get('game');
  console.log('Checking URL for game ID:', gameId);
  if (gameId) {
    gameState.gameId = gameId;
    gameState.gameMode = 'multiplayer';
    gameState.isHost = false; // This player is joining, not hosting
    gameState.opponentPeerId = gameId;
    console.log(`Joining game: ${gameId} as guest`);

    // Hide invite section for guests (they're joining, not hosting)
    const inviteSection = document.querySelector('.invite-section');
    if (inviteSection) {
      inviteSection.style.display = 'none';
    }

    // Hide join section for guests (they're already joining via URL)
    const joinSection = document.querySelector('.join-section');
    if (joinSection) {
      joinSection.style.display = 'none';
    }

    // Hide AI controls for guests
    const aiControls = document.querySelector('.ai-controls');
    if (aiControls) {
      aiControls.style.display = 'none';
    }

    // Update hostPlayer name to "Host" for guests
    const hostPlayerName = document.querySelector('#hostPlayer .player-name');
    if (hostPlayerName) {
      hostPlayerName.textContent = 'Host';
    }

    // Update UI to show joining
    const connectionStatus = document.getElementById('connectionStatus');
    if (connectionStatus) {
      connectionStatus.textContent = 'Connecting to host...';
    }

    // Connect to PeerJS
    connectPeer();
  } else {
    // No game ID in URL, this is a new game - host mode
    gameState.isHost = true;
    gameState.gameMode = 'multiplayer'; // Set to multiplayer mode
    // Generate a game ID for the host with retry logic
    generateUniqueGameId();
  }
}

// Generate a unique game ID with retry logic
function generateUniqueGameId(retryCount = 0) {
  const maxRetries = 5;
  const newGameId = Math.random().toString(36).substring(2, 8).toUpperCase();
  gameState.gameId = newGameId;
  console.log(`Attempting to create game: ${newGameId} (attempt ${retryCount + 1}/${maxRetries})`);

  // Update invite link with the new game ID
  if (inviteLink) {
    inviteLink.value = generateInviteLink();
  }

  // Show lobby info
  const lobbyInfoPanel = document.getElementById('lobbyInfoPanel');
  if (lobbyInfoPanel) {
    lobbyInfoPanel.classList.remove('hidden');
  }

  // Connect to PeerJS
  connectPeer(retryCount, maxRetries);
}

// Generate invite link
function generateInviteLink() {
  const baseUrl = window.location.origin + window.location.pathname;
  return `${baseUrl}?game=${gameState.gameId}`;
}

// Initialize invite link if element exists
if (inviteLink) {
  inviteLink.value = generateInviteLink();
}

// Check for game ID on page load
checkGameIdInURL();

// Token selection
tokenOptions.forEach(option => {
  option.addEventListener('click', () => {
    tokenOptions.forEach(opt => opt.classList.remove('selected'));
    option.classList.add('selected');
    gameState.selectedToken = option.dataset.token;
    gameState.selectedModel = option.dataset.model;

    console.log('Token selected:', gameState.selectedToken, 'isHost:', gameState.isHost);

    const selectedImg = option.querySelector('img').src;

    // Update token display
    if (gameState.isHost) {
      // Host updates their own lobby entry (#hostPlayer)
      const hostPlayer = document.getElementById('hostPlayer');
      if (hostPlayer) {
        let tokenImg = hostPlayer.querySelector('.player-token-img');
        const tokenEmoji = hostPlayer.querySelector('.player-token');
        if (tokenEmoji) tokenEmoji.remove();
        if (!tokenImg) {
          tokenImg = document.createElement('img');
          tokenImg.className = 'player-token-img';
          hostPlayer.insertBefore(tokenImg, hostPlayer.querySelector('.player-name'));
        }
        tokenImg.src = selectedImg;
        tokenImg.style.display = 'block';
        tokenImg.alt = gameState.selectedToken;
      }
    } else {
      // Guest updates their own player item
      const myPlayerItem = document.getElementById(`player-${gameState.myPeerId}`);
      if (myPlayerItem) {
        let tokenImg = myPlayerItem.querySelector('.player-token-img');
        let tokenEmoji = myPlayerItem.querySelector('.player-token');

        if (tokenImg) {
          tokenImg.src = selectedImg;
          tokenImg.style.display = 'block';
        } else if (tokenEmoji) {
          tokenEmoji.remove();
          const newImg = document.createElement('img');
          newImg.className = 'player-token-img';
          newImg.src = selectedImg;
          newImg.alt = gameState.selectedToken;
          myPlayerItem.insertBefore(newImg, myPlayerItem.querySelector('.player-name'));
        }
      }
    }

    // If in multiplayer mode and token is selected, sync lobby state
    if (gameState.gameMode === 'multiplayer') {
      if (gameState.isHost) {
        if (gameState.lobbyRoster[0]) gameState.lobbyRoster[0].token = gameState.selectedToken;
        sendLobbyState();
        renderLobbyRoster();
      } else if (gameState.conn) {
        sendTokenSelected();
      }
      updateStartButton();
    } else {
      updateStartButton();
    }
  });
});

// Lobby burger menu (mobile) — toggles secondary options
const lobbyBurger = document.getElementById('lobbyBurger');
const lobbyCollapsible = document.getElementById('lobbyCollapsible');
if (lobbyBurger && lobbyCollapsible) {
  lobbyBurger.addEventListener('click', () => {
    const open = lobbyCollapsible.classList.toggle('open');
    lobbyBurger.classList.toggle('open', open);
    lobbyBurger.textContent = open ? '✕ Close' : '☰ Options';
  });
}

// Copy invite link
if (copyBtn && inviteLink) {
  copyBtn.addEventListener('click', () => {
    inviteLink.select();
    document.execCommand('copy');
    copyBtn.textContent = 'Copied!';
    setTimeout(() => {
      copyBtn.textContent = 'Copy';
    }, 2000);
  });
}

// Join by lobby code
if (joinBtn && joinCodeInput) {
  joinBtn.addEventListener('click', () => {
    const lobbyCode = joinCodeInput.value.trim().toUpperCase();
    if (lobbyCode.length === 6) {
      console.log('Joining lobby with code:', lobbyCode);
      // Navigate to the same page with the game parameter
      const baseUrl = window.location.origin + window.location.pathname;
      window.location.href = `${baseUrl}?game=${lobbyCode}`;
    } else {
      joinCodeInput.style.borderColor = 'rgba(255, 100, 100, 0.5)';
      setTimeout(() => {
        joinCodeInput.style.borderColor = 'rgba(255, 255, 255, 0.06)';
      }, 2000);
    }
  });

  // Allow pressing Enter to join
  joinCodeInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
      joinBtn.click();
    }
  });
}

// Max players selector (host only - guests can't change the cap)
const maxPlayersSelect = document.getElementById('maxPlayersSelect');
const maxPlayersSection = document.getElementById('maxPlayersSection');
if (maxPlayersSelect) {
  maxPlayersSelect.addEventListener('change', () => {
    gameState.maxPlayers = parseInt(maxPlayersSelect.value, 10) || 2;
    sendLobbyState();
    console.log('Max players set to:', gameState.maxPlayers);
  });
}
if (maxPlayersSection && !gameState.isHost) {
  maxPlayersSection.style.display = 'none';
}

// Fake game join functionality
function setupGameJoinButtons() {
  const gameJoinBtns = document.querySelectorAll('.game-join-btn:not(.game-join-btn-disabled)');
  console.log('Setting up join buttons, found:', gameJoinBtns.length);
  gameJoinBtns.forEach(btn => {
    // Remove existing listeners to prevent duplicates
    const newBtn = btn.cloneNode(true);
    btn.parentNode.replaceChild(newBtn, btn);

    newBtn.addEventListener('click', () => {
      console.log('Join button clicked');
      const gameItem = newBtn.closest('.game-item');
      const takenTokens = gameItem?.dataset.takenTokens || '';

      // Store the specific game item
      currentJoinGameItem = gameItem;

      // Show token selection overlay
      showTokenSelection(takenTokens);
    });
  });
}

function showTokenSelection(takenTokensStr) {
  const takenTokens = takenTokensStr.split(',').map(t => t.trim()).filter(t => t);

  // Reset all tokens
  const joinTokenOptions = joinTokenGrid?.querySelectorAll('.token-option');
  if (!joinTokenOptions) return;

  joinTokenOptions.forEach(option => {
    option.classList.remove('selected', 'disabled');
    const token = option.dataset.token;

    // Disable if token is taken
    if (takenTokens.includes(token)) {
      option.classList.add('disabled');
    }
  });

  joinTokenOverlay.style.display = 'flex';
}

// Initial setup
setupGameJoinButtons();

// Handle token selection in join overlay
if (joinTokenGrid) {
  const joinTokenOptions = joinTokenGrid.querySelectorAll('.token-option');
  joinTokenOptions.forEach(option => {
    option.addEventListener('click', () => {
      // Don't allow clicking disabled tokens
      if (option.classList.contains('disabled')) {
        return;
      }

      // Remove selected class from all
      joinTokenOptions.forEach(opt => opt.classList.remove('selected'));
      // Add selected class to clicked
      option.classList.add('selected');

      const token = option.dataset.token;
      const model = option.dataset.model;

      // Hide overlays
      joinTokenOverlay.style.display = 'none';
      if (gamesProgressOverlay) gamesProgressOverlay.style.display = 'none';

      // Join the fake game
      joinFakeGame(token, model);
    });
  });
}

// Store the currently joining game's data
let currentJoinGameTakenTokens = [];
let currentJoinGameStatus = 'In Lobby';
let currentJoinGameItem = null;

function joinFakeGame(selectedToken, selectedModel) {
  // Get the taken tokens and status from the stored game item
  if (currentJoinGameItem) {
    const takenTokensStr = currentJoinGameItem.dataset.takenTokens;
    const gameStatusStr = currentJoinGameItem.dataset.gameStatus;

    currentJoinGameTakenTokens = takenTokensStr ? takenTokensStr.split(',').map(t => t.trim()).filter(t => t) : [];
    currentJoinGameStatus = gameStatusStr || 'In Lobby';

    console.log('Joining game with tokens:', currentJoinGameTakenTokens);
    console.log('Game status:', currentJoinGameStatus);
  }

  // Create AI players for the fake players first
  const allTokens = [
    { token: 'Bentley', model: 'Models/2025_bentley_continental_gt_speed/scene.gltf' },
    { token: 'Helicopter', model: 'Models/Helicopter/helicopter.glb' },
    { token: 'TopHat', model: 'Models/TopHat/tophat.glb' },
    { token: 'Shoe', model: 'Models/Shoe/shoe.glb' },
    { token: 'Cheeseburger', model: 'Models/Cheeseburger/cheeseburger.glb' },
    { token: 'CoffeeCup', model: 'Models/CoffeeCup/coffee.gltf' },
    { token: 'Football', model: 'Models/Football/football.glb' },
    { token: 'WhiteGirlIdle', model: 'Models/WhiteGirlIdle/Standing Idle.fbx' }
  ];

  gameState.players = [];

  // Create AI players for each taken token
  currentJoinGameTakenTokens.forEach((takenToken, index) => {
    const tokenData = allTokens.find(t => t.token === takenToken);
    if (tokenData) {
      const aiPlayerData = {
        name: `Player ${index + 1}`,
        token: takenToken,
        model: tokenData.model,
        isHuman: false,
        isAI: true,
        position: 0,
        money: 2500,
        isInJail: false,
        jailTurns: 0,
        properties: [],
        getOutOfJailCards: 0
      };

      // Add walk model for female AI character
      if (takenToken === 'WhiteGirlIdle') {
        aiPlayerData.walkModel = 'Models/WhiteGirlWalk/Walking.fbx';
      }

      gameState.players.push(aiPlayerData);
    }
  });

  // Add the joining player last with correct player number
  const joiningPlayerNumber = currentJoinGameTakenTokens.length + 1;
  const playerData = {
    name: `Player ${joiningPlayerNumber}`,
    token: selectedToken,
    model: selectedModel,
    isHuman: true,
    isAI: false,
    position: 0,
    money: 2500,
    isInJail: false,
    jailTurns: 0,
    properties: [],
    getOutOfJailCards: 0
  };

  // Add walk model for female character
  if (selectedToken === 'WhiteGirlIdle') {
    playerData.walkModel = 'Models/WhiteGirlWalk/Walking.fbx';
  }

  gameState.players.push(playerData);
  gameState.selectedToken = selectedToken;
  gameState.selectedModel = selectedModel;
  gameState.gameMode = 'ai'; // Treat as AI mode since we're playing against fake players
  gameState.aiCount = currentJoinGameTakenTokens.length;
  gameState.isFakeGame = true; // Flag to identify fake games

  // Start turn at Player 1 (index 0) - turn order always starts from first player
  gameState.currentPlayerIndex = 0;

  console.log('Joined fake game with players:', gameState.players.map(p => `${p.name} (${p.token})`));

  // Check if game is already in progress
  if (currentJoinGameStatus === 'In Game') {
    // Start immediately if game is in progress
    startJoinedGame();
  } else {
    // Show waiting lobby if game hasn't started
    showJoinedLobby();
  }
}

function showJoinedLobby() {
  // Hide main lobby overlay
  document.getElementById('lobbyOverlay').style.display = 'none';
  if (gamesProgressOverlay) gamesProgressOverlay.style.display = 'none';

  // Show joined lobby overlay
  const joinedLobbyOverlay = document.getElementById('joinedLobbyOverlay');
  if (!joinedLobbyOverlay) {
    // Create joined lobby overlay if it doesn't exist
    createJoinedLobbyOverlay();
  } else {
    joinedLobbyOverlay.style.display = 'flex';
  }

  // Update player list in joined lobby
  updateJoinedLobbyPlayers();

  // Simulate waiting before game starts
  setTimeout(() => {
    if (currentJoinGameStatus !== 'In Game') {
      startJoinedGame();
    }
  }, 3000 + Math.random() * 2000); // Wait 3-5 seconds
}

function createJoinedLobbyOverlay() {
  const overlay = document.createElement('div');
  overlay.id = 'joinedLobbyOverlay';
  overlay.className = 'joined-lobby-overlay';
  overlay.style.display = 'flex';
  overlay.innerHTML = `
    <div class="joined-lobby-container">
      <h2 class="joined-lobby-title">Waiting for game to start...</h2>
      <div class="joined-lobby-players" id="joinedLobbyPlayers"></div>
      <div class="joined-lobby-status">Game will start soon</div>
    </div>
  `;
  document.body.appendChild(overlay);

  // Add CSS
  const style = document.createElement('style');
  style.textContent = `
    .joined-lobby-overlay {
      position: fixed;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      background: rgba(0, 0, 0, 0.8);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 1600;
      backdrop-filter: blur(10px);
    }
    .joined-lobby-container {
      background: rgba(26, 26, 46, 0.9);
      backdrop-filter: blur(20px);
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 16px;
      padding: 32px;
      max-width: 500px;
      width: 90%;
      display: flex;
      flex-direction: column;
      gap: 20px;
      box-shadow: 0 20px 60px rgba(0, 0, 0, 0.5);
    }
    .joined-lobby-title {
      font-size: 1.5rem;
      font-weight: 700;
      color: #ffffff;
      text-align: center;
      margin: 0;
      letter-spacing: 1px;
    }
    .joined-lobby-players {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      justify-content: center;
    }
    .joined-lobby-player {
      display: flex;
      align-items: center;
      gap: 6px;
      background: rgba(255, 255, 255, 0.05);
      padding: 8px 12px;
      border-radius: 8px;
      font-size: 0.85rem;
      color: rgba(255, 255, 255, 0.8);
    }
    .joined-lobby-player img {
      width: 24px;
      height: 24px;
      object-fit: contain;
    }
    .joined-lobby-status {
      text-align: center;
      color: rgba(255, 255, 255, 0.5);
      font-size: 0.9rem;
    }
  `;
  document.head.appendChild(style);
}

function updateJoinedLobbyPlayers() {
  const playersContainer = document.getElementById('joinedLobbyPlayers');
  if (!playersContainer) return;

  const tokenImages = {
    'Bentley': 'tokenimages/bentley.png',
    'Helicopter': 'tokenimages/helicopter.png',
    'TopHat': 'tokenimages/top_hat.png',
    'Shoe': 'tokenimages/shoe.png',
    'Cheeseburger': 'tokenimages/burger.png',
    'CoffeeCup': 'tokenimages/coffee.png',
    'Football': 'tokenimages/football.png',
    'WhiteGirlIdle': 'tokenimages/whitegirlmodel.png'
  };

  playersContainer.innerHTML = gameState.players.map(player => {
    const tokenImage = tokenImages[player.token] || '';
    return `
      <div class="joined-lobby-player">
        <img src="${tokenImage}" alt="${player.token}">
        <span>${player.name}</span>
      </div>
    `;
  }).join('');
}

function startJoinedGame() {
  // Hide joined lobby overlay
  const joinedLobbyOverlay = document.getElementById('joinedLobbyOverlay');
  if (joinedLobbyOverlay) {
    joinedLobbyOverlay.style.display = 'none';
  }

  // Show game UI
  document.getElementById('gameUI').style.display = 'flex';

  gameState.gameStarted = true;
  window.gameOverShown = false;

  // Start turn at Player 1 (index 0) - turn order always starts from first player
  gameState.currentPlayerIndex = 0;

  // If joining an in-progress game, randomize positions and money for realism
  if (currentJoinGameStatus === 'In Game') {
    gameState.players.forEach((player, index) => {
      if (player.isAI) { // Only randomize AI players, not the human player
        player.position = Math.floor(Math.random() * 40);
        player.money = 1500 + Math.floor(Math.random() * 2000);
        player.properties = [];
        // Give them some random properties
        const numProperties = Math.floor(Math.random() * 5);
        for (let i = 0; i < numProperties; i++) {
          const randomPropIndex = Math.floor(Math.random() * 40);
          player.properties.push(randomPropIndex);
        }
      }
    });
  }

  // Initialize the game
  initializeGame();
}

// Cancel join token selection
if (joinTokenCancelBtn) {
  joinTokenCancelBtn.addEventListener('click', () => {
    joinTokenOverlay.style.display = 'none';
  });
}

// ===== GAMES IN PROGRESS — deterministic simulated lobby directory =====
// Lobbies are generated from a seed based on the current 30-minute bucket in
// Phoenix time (America/Phoenix, UTC-7, no DST). Same bucket = same lobby list
// for every visitor, so the directory looks shared and survives refreshes.
const GAMES_PAGE_SIZE = 8;
const GAMES_BUCKET_MS = 30 * 60 * 1000;
const GAMES_LOAD_DELAY_MS = 1200;

const GAMES_TOKEN_INFO = [
  { token: 'Bentley', img: 'tokenimages/bentley.png' },
  { token: 'Helicopter', img: 'tokenimages/helicopter.png' },
  { token: 'TopHat', img: 'tokenimages/top_hat.png' },
  { token: 'Shoe', img: 'tokenimages/shoe.png' },
  { token: 'Cheeseburger', img: 'tokenimages/burger.png' },
  { token: 'CoffeeCup', img: 'tokenimages/coffee.png' },
  { token: 'Football', img: 'tokenimages/football.png' },
  { token: 'WhiteGirlIdle', img: 'tokenimages/whitegirlmodel.png' }
];

// Glendale, AZ activity curve — active lobbies by hour of day (Phoenix time)
const GAMES_ACTIVITY_CURVE = [
  2, 2, 2, 3, 3, 6, 12, 16, 20, 23, 24, 25, 23, 22, 23, 24, 26, 30, 35, 39, 37, 31, 23, 15
];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gamesCurrentBucket() {
  // Phoenix is always UTC-7 (no DST)
  return Math.floor((Date.now() - 7 * 60 * 60 * 1000) / GAMES_BUCKET_MS);
}

function gamesPhoenixHour() {
  const phoenixMs = Date.now() - 7 * 60 * 60 * 1000;
  return new Date(phoenixMs).getUTCHours();
}

function generateLobbyDirectory() {
  const bucket = gamesCurrentBucket();
  const hour = gamesPhoenixHour();
  const rng = mulberry32((bucket * 2654435761) >>> 0);

  const base = GAMES_ACTIVITY_CURVE[hour];
  const target = Math.max(2, Math.round(base * (0.85 + rng() * 0.3)));

  const lobbies = [];
  let guard = 0;
  while (lobbies.length < target && guard++ < target * 80) {
    // Lobby lifetime: created 0-18h ago, lives 2-17h. Only keep still-active ones.
    const createdAgo = Math.floor(rng() * 36);
    const lifespan = 4 + Math.floor(rng() * 30);
    if (createdAgo > lifespan) continue;

    const playerCount = 1 + Math.floor(rng() * 6); // 1-6 seated players
    const pool = GAMES_TOKEN_INFO.slice();
    const seated = [];
    for (let i = 0; i < playerCount; i++) {
      seated.push(pool.splice(Math.floor(rng() * pool.length), 1)[0]);
    }

    const r = rng();
    const status = r < 0.58 ? 'In Lobby' : r < 0.85 ? 'In Game' : 'Full';

    lobbies.push({
      tokens: seated.map(t => t.token),
      imgs: seated.map(t => t.img),
      status,
      sortKey: rng()
    });
  }

  lobbies.sort((a, b) => a.sortKey - b.sortKey);
  return lobbies;
}

let gamesListEl = null;
let gamesDirectory = [];
let gamesRendered = 0;
let gamesLoadingMore = false;

// Initialize gamesListEl - check immediately and on DOM ready
function initGamesListEl() {
  gamesListEl = document.getElementById('gamesList');
  gamesProgressOverlay = document.getElementById('gamesProgressOverlay');
  initGamesScrollContainer();
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initGamesListEl);
} else {
  initGamesListEl();
}

function renderGameItem(lobby) {
  const item = document.createElement('div');
  item.className = 'game-item';
  item.dataset.takenTokens = lobby.tokens.join(',');
  item.dataset.gameStatus = lobby.status;

  const playersHtml = lobby.tokens.map((t, i) =>
    `<div class="game-player"><img src="${lobby.imgs[i]}" alt="${t}"><span>P${i + 1}</span></div>`
  ).join('');

  let statusClass = '';
  let btnHtml = '';
  if (lobby.status === 'In Lobby') {
    btnHtml = '<button class="game-join-btn">Join</button>';
  } else if (lobby.status === 'In Game') {
    statusClass = 'game-status-ingame';
    btnHtml = '<button class="game-join-btn game-join-btn-disabled">In Game</button>';
  } else {
    statusClass = 'game-status-full';
    btnHtml = '<button class="game-join-btn game-join-btn-disabled">Full</button>';
  }

  item.innerHTML = `
    <div class="game-players">${playersHtml}</div>
    <span class="game-status ${statusClass}">${lobby.status}</span>
    ${btnHtml}
  `;
  return item;
}

function appendGamesBatch() {
  gamesListEl = document.getElementById('gamesList');
  if (!gamesListEl) {
    console.error('gamesList element not found in appendGamesBatch');
    return;
  }
  const end = Math.min(gamesRendered + GAMES_PAGE_SIZE, gamesDirectory.length);
  const frag = document.createDocumentFragment();
  for (; gamesRendered < end; gamesRendered++) {
    frag.appendChild(renderGameItem(gamesDirectory[gamesRendered]));
  }
  gamesListEl.appendChild(frag);
  setupGameJoinButtons();
}

function renderGamesProgress() {
  gamesListEl = document.getElementById('gamesList');
  if (!gamesListEl) {
    console.error('gamesList element not found');
    return;
  }
  gamesDirectory = generateLobbyDirectory();
  gamesRendered = 0;
  gamesListEl.innerHTML = '';
  const loader = document.getElementById('gamesListLoader');
  if (loader) loader.remove();
  appendGamesBatch();
}

function ensureGamesListLoader() {
  let loader = document.getElementById('gamesListLoader');
  if (!loader) {
    loader = document.createElement('div');
    loader.id = 'gamesListLoader';
    loader.className = 'games-list-loader';
    loader.innerHTML = '<span></span><span></span><span></span>';
  }
  return loader;
}

// Infinite-scroll style lazy loading: near the bottom, show a brief 3-dot
// loader, then append the next batch of lobbies.
let gamesScrollContainer = null;
function initGamesScrollContainer() {
  if (gamesProgressOverlay) {
    gamesScrollContainer = gamesProgressOverlay.querySelector('.games-progress-container');
    if (gamesScrollContainer) {
      gamesScrollContainer.addEventListener('scroll', () => {
        if (gamesLoadingMore || gamesRendered >= gamesDirectory.length) return;
        const nearBottom = gamesScrollContainer.scrollTop + gamesScrollContainer.clientHeight
          >= gamesScrollContainer.scrollHeight - 40;
        if (!nearBottom) return;

        gamesLoadingMore = true;
        if (gamesListEl) gamesListEl.appendChild(ensureGamesListLoader());
        setTimeout(() => {
          const loader = document.getElementById('gamesListLoader');
          if (loader) loader.remove();
          appendGamesBatch();
          gamesLoadingMore = false;
        }, GAMES_LOAD_DELAY_MS);
      });
    }
  }
}

// Games in Progress button
if (gamesProgressBtn) {
  gamesProgressBtn.addEventListener('click', () => {
    renderGamesProgress();
    if (gamesProgressOverlay) gamesProgressOverlay.style.display = 'flex';
  });
}

// Close games progress overlay
if (gamesProgressCloseBtn) {
  gamesProgressCloseBtn.addEventListener('click', () => {
    if (gamesProgressOverlay) gamesProgressOverlay.style.display = 'none';
  });
}

// Helicopter in lobby scene
let lobbyHelicopterScene, lobbyHelicopterCamera, lobbyHelicopterRenderer;
let lobbyHelicopter = null;
let lobbyHelicopterMixer = null;
let lobbyHelicopterInitialized = false;
let helicopterVisible = true;
let helicopterNextSpawnTime = 0;
let helicopterDirection = 1; // 1 = right, -1 = left

let lobbyHelicopter2 = null;
let lobbyHelicopter2Mixer = null;
let helicopter2Visible = false;
let helicopter2NextSpawnTime = 0;
let helicopter2Direction = -1; // Left direction
let activeHelicopter = 1; // 1 or 2
let lobbyHelicopterFrame = 0; // Frame counter for throttled rendering

function initLobbyHelicopter() {
  if (lobbyHelicopterInitialized) return;

  const container = document.getElementById('lobbyHelicopterContainer');
  if (!container) return;

  const width = window.innerWidth;
  const height = window.innerHeight;

  // Scene
  lobbyHelicopterScene = new THREE.Scene();
  lobbyHelicopterScene.background = new THREE.Color(0x1a1a2e);

  // Camera
  lobbyHelicopterCamera = new THREE.PerspectiveCamera(35, width / height, 0.1, 1000);
  lobbyHelicopterCamera.position.set(0, 1, 15);
  lobbyHelicopterCamera.lookAt(0, 0, 0);

  // Renderer
  lobbyHelicopterRenderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  lobbyHelicopterRenderer.setSize(width, height);
  lobbyHelicopterRenderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
  container.appendChild(lobbyHelicopterRenderer.domElement);

  // Lights
  const ambientLight = new THREE.AmbientLight(0xffffff, 0.6);
  lobbyHelicopterScene.add(ambientLight);

  const directionalLight = new THREE.DirectionalLight(0xffffff, 0.8);
  directionalLight.position.set(5, 10, 7);
  lobbyHelicopterScene.add(directionalLight);

  // Load helicopter model
  const loader = new THREE.GLTFLoader();
  loader.load('Models/Helicopter/helicopter.glb', (gltf) => {
    lobbyHelicopter = gltf.scene;
    lobbyHelicopter.scale.set(0.03, 0.03, 0.03);
    lobbyHelicopter.position.set(-5, -1, 0);
    lobbyHelicopter.rotation.y = 0;
    lobbyHelicopterScene.add(lobbyHelicopter);

    console.log('Helicopter loaded, animations:', gltf.animations.length);

    // Setup animation mixer - play all animations
    if (gltf.animations && gltf.animations.length > 0) {
      lobbyHelicopterMixer = new THREE.AnimationMixer(lobbyHelicopter);
      gltf.animations.forEach((clip) => {
        const action = lobbyHelicopterMixer.clipAction(clip);
        action.play();
        console.log('Playing animation:', clip.name);
      });
    } else {
      console.log('No animations found in helicopter model');
    }

    // Load second helicopter (flying left)
    loader.load('Models/Helicopter/helicopter.glb', (gltf2) => {
      lobbyHelicopter2 = gltf2.scene;
      lobbyHelicopter2.scale.set(0.03, 0.03, 0.03);
      lobbyHelicopter2.position.set(20, -1, 0);
      lobbyHelicopter2.rotation.y = Math.PI; // Face left
      lobbyHelicopter2.visible = false;
      lobbyHelicopterScene.add(lobbyHelicopter2);

      // Setup animation mixer for second helicopter
      if (gltf2.animations && gltf2.animations.length > 0) {
        lobbyHelicopter2Mixer = new THREE.AnimationMixer(lobbyHelicopter2);
        gltf2.animations.forEach((clip) => {
          const action = lobbyHelicopter2Mixer.clipAction(clip);
          action.play();
        });
      }

      // Set initial spawn time for second helicopter
      helicopter2NextSpawnTime = Date.now() + 3000 + Math.random() * 2000;

      lobbyHelicopterInitialized = true;
      animateLobbyHelicopter();
    });
  }, undefined, (error) => {
    console.error('Error loading lobby helicopter:', error);
  });
}

function animateLobbyHelicopter() {
  if (!lobbyHelicopterInitialized) return;

  // Pause animation when games overlay is open to reduce lag
  if (gamesProgressOverlay && gamesProgressOverlay.style.display === 'flex') {
    requestAnimationFrame(animateLobbyHelicopter);
    return;
  }

  // Pause animation when join token overlay is open
  if (joinTokenOverlay && joinTokenOverlay.style.display === 'flex') {
    requestAnimationFrame(animateLobbyHelicopter);
    return;
  }

  // Pause animation when joined lobby overlay is open
  const joinedLobbyOverlay = document.getElementById('joinedLobbyOverlay');
  if (joinedLobbyOverlay && joinedLobbyOverlay.style.display === 'flex') {
    requestAnimationFrame(animateLobbyHelicopter);
    return;
  }

  requestAnimationFrame(animateLobbyHelicopter);

  // Update animation mixers at higher framerate
  if (lobbyHelicopterMixer) {
    lobbyHelicopterMixer.update(0.033);
  }
  if (lobbyHelicopter2Mixer) {
    lobbyHelicopter2Mixer.update(0.033);
  }

  const time = Date.now() * 0.001;

  // Animate first helicopter - fly to the right
  if (lobbyHelicopter && activeHelicopter === 1) {
    if (helicopterVisible) {
      lobbyHelicopter.position.x += 0.25;
      lobbyHelicopter.position.y = -1 + Math.sin(time * 2) * 0.1;

      // Hide when it goes off screen and switch to second helicopter
      if (lobbyHelicopter.position.x > 20) {
        helicopterVisible = false;
        lobbyHelicopter.visible = false;
        activeHelicopter = 2;
        // Set random spawn time for second helicopter
        helicopter2NextSpawnTime = Date.now() + (2000 + Math.random() * 3000);
      }
    } else {
      // Check if it's time to respawn
      if (Date.now() > helicopterNextSpawnTime) {
        helicopterVisible = true;
        lobbyHelicopter.visible = true;
        lobbyHelicopter.position.x = -20;
      }
    }
  }

  // Animate second helicopter - fly to the left
  if (lobbyHelicopter2 && activeHelicopter === 2) {
    if (helicopter2Visible) {
      lobbyHelicopter2.position.x -= 0.25;
      lobbyHelicopter2.position.y = -1 + Math.sin(time * 2) * 0.1;

      // Hide when it goes off screen and switch to first helicopter
      if (lobbyHelicopter2.position.x < -20) {
        helicopter2Visible = false;
        lobbyHelicopter2.visible = false;
        activeHelicopter = 1;
        // Set random spawn time for first helicopter
        helicopterNextSpawnTime = Date.now() + (2000 + Math.random() * 3000);
      }
    } else {
      // Check if it's time to respawn
      if (Date.now() > helicopter2NextSpawnTime) {
        helicopter2Visible = true;
        lobbyHelicopter2.visible = true;
        lobbyHelicopter2.position.x = 20;
      }
    }
  }

  // Render at ~30fps instead of full refresh rate to reduce GPU/CPU load
  lobbyHelicopterFrame++;
  if (lobbyHelicopterFrame % 2 === 0) {
    lobbyHelicopterRenderer.render(lobbyHelicopterScene, lobbyHelicopterCamera);
  }
}

function removeLobbyHelicopter() {
  if (lobbyHelicopterRenderer) {
    const container = document.getElementById('lobbyHelicopterContainer');
    if (container && lobbyHelicopterRenderer.domElement) {
      container.removeChild(lobbyHelicopterRenderer.domElement);
    }
    lobbyHelicopterRenderer.dispose();
    lobbyHelicopterRenderer = null;
  }
  lobbyHelicopter = null;
  lobbyHelicopterMixer = null;
  lobbyHelicopterInitialized = false;
}

// Add AI opponents
addAiBtn.addEventListener('click', () => {
  if (gameState.aiCount < 3) {
    gameState.aiCount++;
    // Only switch to local 'ai' mode when no remote guests are in the lobby -
    // with guests connected this becomes a mixed human+AI multiplayer game
    if (Object.keys(gameState.connections).length === 0) {
      gameState.gameMode = 'ai';
    }
    aiCount.textContent = `${gameState.aiCount} opponent${gameState.aiCount > 1 ? 's' : ''}`;
    updatePlayerList();
    updateStartButton();
  }
});

// Update player list
function updatePlayerList() {
  // Clear existing AI players
  const existingAiPlayers = playerList.querySelectorAll('.ai-player');
  existingAiPlayers.forEach(player => player.remove());

  // Available tokens (excluding player's selection)
  const allTokens = ['Bentley', 'Helicopter', 'TopHat', 'Shoe', 'Cheeseburger', 'CoffeeCup', 'Football', 'WhiteGirlIdle'];
  const availableTokens = allTokens.filter(t => t !== gameState.selectedToken);
  
  // Shuffle and assign tokens to AI
  const shuffledTokens = [...availableTokens].sort(() => Math.random() - 0.5);
  gameState.aiSelectedTokens = shuffledTokens.slice(0, gameState.aiCount);

  // Add AI players to lobby UI
  const tokenImageMap = {
    'Bentley': 'bentley',
    'Helicopter': 'helicopter',
    'TopHat': 'top_hat',
    'Shoe': 'shoe',
    'Cheeseburger': 'burger',
    'CoffeeCup': 'coffee',
    'Football': 'football',
    'WhiteGirlIdle': 'whitegirlmodel'
  };

  for (let i = 0; i < gameState.aiCount; i++) {
    const token = gameState.aiSelectedTokens[i];
    const tokenImage = tokenImageMap[token] || 'burger';

    const aiPlayer = document.createElement('div');
    aiPlayer.className = 'player-item ai-player';
    aiPlayer.innerHTML = `
      <img src="tokenimages/${tokenImage}.png" class="player-token-img" alt="AI Token">
      <span class="player-name">Player ${Math.max(gameState.lobbyRoster.length, 1) + i + 1}</span>
    `;
    playerList.appendChild(aiPlayer);
  }

  // Update AI count text
  if (gameState.aiCount === 0) {
    aiCount.textContent = 'Add opponents';
  } else {
    aiCount.textContent = `${gameState.aiCount} opponent${gameState.aiCount > 1 ? 's' : ''}`;
  }
}

// Update start button state
function updateStartButton() {
  const hasToken = gameState.selectedToken !== null;
  const isMultiplayer = gameState.gameMode === 'multiplayer';
  const hasGuests = gameState.isHost && Object.keys(gameState.connections).length > 0;

  console.log('updateStartButton called - hasToken:', hasToken, 'selectedToken:', gameState.selectedToken, 'aiCount:', gameState.aiCount, 'gameMode:', gameState.gameMode, 'hasGuests:', hasGuests);

  // Guest: the button readies up once a token is picked
  if (isMultiplayer && !gameState.isHost) {
    if (hasToken) {
      startGameBtn.textContent = 'Ready';
      startGameBtn.disabled = false;
      startGameBtn.classList.add('enabled');
    } else {
      startGameBtn.textContent = 'Select a token';
      startGameBtn.disabled = true;
      startGameBtn.classList.remove('enabled');
    }
    return;
  }

  // AI fill-in opponents: start right away, but only when no remote guests
  // are waiting in the lobby (with guests, everyone must ready up first)
  if (gameState.aiCount > 0 && hasToken && !(isMultiplayer && hasGuests)) {
    startGameBtn.disabled = false;
    startGameBtn.classList.add('enabled');
    startGameBtn.textContent = 'Start Game';
    return;
  }

  // Host in multiplayer: every joined guest must have a token and be ready
  let canStartMultiplayer = false;
  if (isMultiplayer && gameState.isHost) {
    if (hasToken) {
      const guests = gameState.lobbyRoster.slice(1).filter(Boolean);
      const allGuestsReady = guests.length > 0 && guests.every(g => g.token && g.ready);
      canStartMultiplayer = hasGuests && allGuestsReady;
      console.log('Host check - hasGuests:', hasGuests, 'guests:', guests.length, 'allGuestsReady:', allGuestsReady);
    } else {
      console.log('Host has not selected token - cannot start');
    }
  }

  if (canStartMultiplayer) {
    startGameBtn.disabled = false;
    startGameBtn.classList.add('enabled');
    startGameBtn.textContent = 'Start Game';
  } else {
    startGameBtn.disabled = true;
    startGameBtn.classList.remove('enabled');
    startGameBtn.textContent = isMultiplayer ? 'Waiting for players...' : 'Start Game';
  }
}

// Initialize game logic (shared between host and guest)
function initializeGame() {
  gameState.gameStarted = true;
  (gameState.players || []).forEach(instrumentPlayerMoney);

  // Reset game over flag
  window.gameOverShown = false;

  // Always start at index 0 (Player 1)
  gameState.currentPlayerIndex = 0;

  // For fake games, if first player is AI, trigger their turn immediately
  if (gameState.isFakeGame && gameState.players[0] && gameState.players[0].isAI) {
    setTimeout(() => {
      roll3DDice();
    }, 2000 + Math.random() * 3000);
  }

  // Start the periodic game end checker
  startGameEndChecker();

  // Remove lobby helicopter when game starts
  removeLobbyHelicopter();

  // Update AI Moves panel title based on game mode
  if (gameState.gameMode === 'multiplayer') {
    const aiMovesTitle = document.getElementById('aiMovesTitle');
    if (aiMovesTitle) {
      aiMovesTitle.textContent = 'Opponent Moves';
    }

    // Show video chat panels for multiplayer games
    const videoPanels = document.querySelectorAll('.sidebar-panel--video');
    videoPanels.forEach(panel => {
      panel.style.display = 'flex';
    });
  } else if (gameState.isFakeGame) {
    const aiMovesTitle = document.getElementById('aiMovesTitle');
    if (aiMovesTitle) {
      aiMovesTitle.textContent = 'Player Moves';
    }
  }

  // Show one blank video screen by default in every video panel
  refreshVideoGrid();

  // Start the animation loop
  animateThreeJS();

  // Create the 3D board
  create3DBoard();

  // Start smart video preloading from position 0 (GO)
  preloadVideosAhead(0);

  // Load 3D token models asynchronously to improve button responsiveness
  setTimeout(() => {
    // Only load the tokens that are actually in the game (human + selected AI tokens)
    gameState.players.forEach((player, index) => {
      // Stagger loading by 500ms each to spread out the load
      setTimeout(() => {
        loadPlayerToken(player, index);
      }, index * 500);
    });

    // Hide lobby and show game UI
    lobbyOverlay.style.display = 'none';
    gameUI.style.display = 'flex';

    // Initialize UI panels
    updatePlayersList();
    updateSpectatorPanel();

    // Show carousel
    showCarousel();
  }, 100);
}

// Update current player UI
function updateCurrentPlayerUI() {
  updatePlayersList();
  updatePlayerMoney();

  // Update roll dice button visibility
  const currentPlayer = gameState.players[gameState.currentPlayerIndex];
  const mobileRollDiceBtn = document.getElementById('mobileRollDiceBtn');

  // In multiplayer mode, only show button if it's the local player's turn
  if (gameState.gameMode === 'multiplayer') {
    const localPlayerIndex = Number.isFinite(gameState.myPlayerIndex) ? gameState.myPlayerIndex : (gameState.isHost ? 0 : 1);
    if (gameState.currentPlayerIndex === localPlayerIndex && currentPlayer && currentPlayer.isHuman) {
      rollDiceBtn.style.display = 'block';
      rollDiceBtn.disabled = false;
      if (mobileRollDiceBtn) mobileRollDiceBtn.style.display = 'block';
    } else {
      rollDiceBtn.style.display = 'none';
      if (mobileRollDiceBtn) mobileRollDiceBtn.style.display = 'none';
    }
  } else {
    // Single player/AI mode
    if (currentPlayer && currentPlayer.isHuman) {
      rollDiceBtn.style.display = 'block';
      rollDiceBtn.disabled = false;
      if (mobileRollDiceBtn) mobileRollDiceBtn.style.display = 'block';
    } else {
      rollDiceBtn.style.display = 'none';
      if (mobileRollDiceBtn) mobileRollDiceBtn.style.display = 'none';
    }
  }

  // Immediately hide roll button if current player is AI
  if (currentPlayer && currentPlayer.isAI) {
    rollDiceBtn.style.display = 'none';
    rollDiceBtn.disabled = true;
    if (mobileRollDiceBtn) mobileRollDiceBtn.style.display = 'none';
  }
}

// Start game
if (startGameBtn) {
  startGameBtn.addEventListener('click', () => {
  // Unlock audio on start game
  const unlockAudio = new Audio();
  unlockAudio.play().catch(() => {});

  if (startGameBtn.disabled) return;

  // In multiplayer mode, only host can start
  if (gameState.gameMode === 'multiplayer' && !gameState.isHost) {
    console.log('Guest clicked Ready - sending ready status to host');
    if (gameState.conn && gameState.conn.open) {
      // Make sure the host has our token before marking us ready
      if (gameState.selectedToken) sendTokenSelected();
      // Send ready message to host
      gameState.conn.send({
        type: 'PLAYER_READY'
      });
    }
    // Change button text to show ready state
    startGameBtn.textContent = 'Waiting for host...';
    startGameBtn.disabled = true;
    startGameBtn.classList.remove('enabled');
    return;
  }

  // Initialize players
  if (gameState.gameMode === 'multiplayer' && gameState.isHost) {
    // N-player lobby: every member becomes a player (index = roster index)
    buildMultiplayerPlayers();
  } else {
    let playerData = {
      name: 'Player 1',
      token: gameState.selectedToken,
      model: gameState.selectedModel,
      isHuman: true,
      isAI: false,
      position: 0,
      money: 2500,
      isInJail: false,
      jailTurns: 0,
      properties: [],
      getOutOfJailCards: 0
    };

    // Add walk model for female character
    if (gameState.selectedToken === 'WhiteGirlIdle') {
      playerData.walkModel = 'Models/WhiteGirlWalk/Walking.fbx';
    }

    gameState.players = [playerData];

    // Add opponent player in multiplayer mode (legacy 1v1 fallback)
    if (gameState.gameMode === 'multiplayer' && gameState.conn && gameState.opponentToken) {
      const opponentData = {
        name: 'Player 2',
        token: gameState.opponentToken,
        model: getTokenModel(gameState.opponentToken),
        isHuman: true,
        isAI: false,
        position: 0,
        money: 2500,
        isInJail: false,
        jailTurns: 0,
        properties: [],
        getOutOfJailCards: 0
      };

      // Add walk model for female character
      if (gameState.opponentToken === 'WhiteGirlIdle') {
        opponentData.walkModel = 'Models/WhiteGirlWalk/Walking.fbx';
      }

      gameState.players.push(opponentData);
      console.log('Added opponent player:', opponentData);
    }
  }

  // Add AI players if any were added in the lobby (solo AI mode and mixed
  // multiplayer lobbies both land here)
  if (gameState.aiCount > 0) {
    const allTokens = [
      { token: 'Bentley', model: 'Models/2025_bentley_continental_gt_speed/scene.gltf' },
      { token: 'Helicopter', model: 'Models/Helicopter/helicopter.glb' },
      { token: 'TopHat', model: 'Models/TopHat/tophat.glb' },
      { token: 'Shoe', model: 'Models/Shoe/shoe.glb' },
      { token: 'Cheeseburger', model: 'Models/Cheeseburger/cheeseburger.glb' },
      { token: 'CoffeeCup', model: 'Models/CoffeeCup/coffee.gltf' },
      { token: 'Football', model: 'Models/Football/football.glb' },
      { token: 'WhiteGirlIdle', model: 'Models/WhiteGirlIdle/Standing Idle.fbx' }
    ];

    // Tokens already taken by human players can't be reused by AI
    const usedTokens = new Set(gameState.players.map(p => p.token));
    const aiTokenPool = [];
    gameState.aiSelectedTokens.forEach(t => {
      if (t && !usedTokens.has(t) && !aiTokenPool.includes(t)) aiTokenPool.push(t);
    });
    allTokens.forEach(t => {
      if (!usedTokens.has(t.token) && !aiTokenPool.includes(t.token)) aiTokenPool.push(t.token);
    });

    for (let i = 0; i < gameState.aiCount && aiTokenPool.length > 0; i++) {
      const tokenName = aiTokenPool[i];
      const tokenData = allTokens.find(t => t.token === tokenName);
      if (!tokenData) continue;

      let aiPlayerData = {
        name: `Player ${gameState.players.length + 1}`,
        token: tokenData.token,
        model: tokenData.model,
        isHuman: false,
        isAI: true,
        position: 0,
        money: 2500,
        isInJail: false,
        jailTurns: 0,
        properties: [],
        getOutOfJailCards: 0
      };

      // Add walk model for female AI character
      if (tokenData.token === 'WhiteGirlIdle') {
        aiPlayerData.walkModel = 'Models/WhiteGirlWalk/Walking.fbx';
      }

      gameState.players.push(aiPlayerData);
    }
  }

  // Broadcast start + the FULL player list (humans + AI) to every guest
  if (gameState.gameMode === 'multiplayer' && gameState.isHost) {
    sendStartGame();
  }

  gameState.gameStarted = true;
  window.gameOverShown = false;

  // Call the shared initialization function
  initializeGame();
  });
}

// Update players list in UI
// Watch every player's money field so ANY balance mutation is traced with
// the calling function's stack - used to hunt down mystery balance changes.
// Dump the trace with: JSON.stringify(window.__moneyTrace)
function instrumentPlayerMoney(player) {
  if (!player || player.__moneyWatched) return;
  let val = player.money;
  Object.defineProperty(player, 'money', {
    get() { return val; },
    set(v) {
      const old = val;
      val = v;
      if (old !== v) {
        const stack = (new Error().stack || '').split('\n').slice(2, 5)
          .map(s => s.trim().replace(/^at\s+/, '').replace(/\s*\(.*$/, ''))
          .filter(Boolean).join(' <- ');
        console.log(`[MONEY TRACE] ${player.name}: $${old} -> $${v} @ ${stack}`);
        (window.__moneyTrace = window.__moneyTrace || []).push({
          t: Date.now(), player: player.name, old, v, stack
        });
      }
    },
    configurable: true,
    enumerable: true
  });
  player.__moneyWatched = true;
}

function updatePlayersList() {
  // Instrument money watchers before any early return so every player is covered
  (gameState.players || []).forEach(instrumentPlayerMoney);
  if (!playersList) return;
  playersList.innerHTML = '';
  
  const tokenImages = {
    'Bentley': 'tokenimages/bentley.png',
    'Helicopter': 'tokenimages/helicopter.png',
    'TopHat': 'tokenimages/top_hat.png',
    'Shoe': 'tokenimages/shoe.png',
    'Cheeseburger': 'tokenimages/burger.png',
    'CoffeeCup': 'tokenimages/coffee.png',
    'Football': 'tokenimages/football.png',
    'WhiteGirlIdle': 'tokenimages/whitegirlmodel.png'
  };
  
  gameState.players.forEach((player, index) => {
    instrumentPlayerMoney(player);
    if (!Number.isFinite(player.money)) {
      console.warn(`[BALANCE] Corrected non-finite balance for ${player.name} (was ${player.money})`);
      player.money = 0;
    }
    const isActive = index === gameState.currentPlayerIndex && !player.eliminated;
    const playerItem = document.createElement('div');
    playerItem.className = `player-item ${isActive ? 'player-item--active' : ''}`;
    if (player.eliminated) {
      playerItem.style.opacity = '0.4';
    }

    const tokenImage = tokenImages[player.token] || '';

    playerItem.innerHTML = `
      <div class="player-info">
        <div class="player-name">${player.name}${player.eliminated ? ' (OUT)' : ''}</div>
        <div class="player-money">$${player.money}</div>
      </div>
      ${tokenImage ? `<img src="${tokenImage}" class="player-token-img" alt="${player.token}" style="width: 32px; height: 32px; object-fit: contain;">` : `<div class="player-token">❓</div>`}
    `;
    
    playersList.appendChild(playerItem);
  });
  
  // console.log(`[BALANCE DEBUG] Updated players list, current player balance: $${gameState.players[gameState.currentPlayerIndex]?.money}`);

  // Update player view indicator
  updatePlayerViewIndicator();
}

// Update the player view indicator in the canvas
function updatePlayerViewIndicator() {
  const indicator = document.getElementById('playerViewIndicator');
  if (!indicator) return;

  const currentPlayer = gameState.players[gameState.currentPlayerIndex];
  if (!currentPlayer) {
    indicator.style.display = 'none';
    return;
  }

  indicator.style.display = 'block';
  indicator.textContent = `${currentPlayer.name}'s Turn`;
}

// Update AI/Opponent moves display
function addAIMove(playerName, action) {
  if (!aiMoves) return;

  // Convert any remaining "AI X" names to "Player X" for consistency
  if (playerName.startsWith('AI ')) {
    const aiIndex = parseInt(playerName.replace('AI ', ''));
    playerName = `Player ${aiIndex + 1}`;
  }

  // Convert "You" to "Player 1" for consistency in fake games
  if (playerName === 'You' && gameState.isFakeGame) {
    playerName = 'Player 1';
  }

  const moveEntry = document.createElement('div');
  moveEntry.className = 'ai-move-entry';
  moveEntry.innerHTML = `
    <span class="ai-move-player">${playerName}</span>
    <span class="ai-move-action">${action}</span>
  `;
  aiMoves.appendChild(moveEntry);
  aiMoves.scrollTop = aiMoves.scrollHeight;
}

// Add opponent move (alias for addAIMove but more semantic for multiplayer)
function addOpponentMove(playerName, action) {
  addAIMove(playerName, action);
}

// Add chat message
function addChatMessage(sender, message) {
  if (!chatMessages) return;
  const chatMessage = document.createElement('div');
  chatMessage.className = 'chat-message';
  chatMessage.innerHTML = `
    <span class="chat-message-author">${sender}:</span>
    <span class="chat-message-text">${message}</span>
  `;
  chatMessages.appendChild(chatMessage);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

// Update properties list
function updatePropertiesList() {
  if (!myProperties) return;
  myProperties.innerHTML = '';
  
  // Show the local player's properties (in multiplayer both players are isHuman)
  const humanPlayer = getLocalPlayer();
  if (!humanPlayer || !humanPlayer.properties) return;
  
  humanPlayer.properties.forEach(propertyPosition => {
    const tile = boardConfig.find(t => t.position === propertyPosition);
    if (!tile) return;
    
    const propertyItem = document.createElement('div');
    propertyItem.className = 'property-item';
    propertyItem.innerHTML = `
      <div class="property-color" style="background: ${tile.color || '#888'};"></div>
      <div class="property-info">
        <div class="property-name">${tile.name}</div>
        <div class="property-rent">Rent: $${tile.rent && tile.rent.length > 0 ? tile.rent[0] : Math.floor(tile.price * 0.1)}</div>
      </div>
    `;
    myProperties.appendChild(propertyItem);
  });
}

// The player on THIS client (host = index 0, guest = index 1 in multiplayer;
// the single isHuman player in fake/AI games)
function getLocalPlayer() {
  if (gameState.gameMode === 'multiplayer') {
    const idx = Number.isFinite(gameState.myPlayerIndex) ? gameState.myPlayerIndex : (gameState.isHost ? 0 : 1);
    return gameState.players[idx] || gameState.players[0];
  }
  return gameState.players.find(p => p.isHuman) || gameState.players[0];
}

// Send both players' balances to the opponent so money stays in sync.
// Player order is identical on both clients (index 0 = host, 1 = guest).
function syncMultiplayerMoney() {
  if (gameState.gameMode !== 'multiplayer') return;
  if (gameState.players.length < 2) return;
  sendToAll({
    type: 'PLAYER_ACTION',
    action: 'MONEY_SYNC',
    monies: gameState.players.map(p => p.money)
  });
}

// Broadcast a player movement to all clients with from/to positions and the
// destination tile name so remote move logs are specific.
function broadcastPlayerMove(playerIndex, fromPosition, toPosition) {
  if (gameState.gameMode !== 'multiplayer') return;
  const to = ((toPosition % 40) + 40) % 40;
  const toTile = boardConfig.find(t => t.position === to);
  sendToAll({
    type: 'PLAYER_ACTION',
    action: 'PLAYER_MOVE',
    position: to,
    from: Number.isFinite(fromPosition) ? ((fromPosition % 40) + 40) % 40 : null,
    tileName: toTile ? toTile.name : null,
    playerIndex: playerIndex
  });
}

// Update player money display
function updatePlayerMoney() {
  if (!playerMoney) return;
  const humanPlayer = getLocalPlayer();
  if (humanPlayer) {
    if (!Number.isFinite(humanPlayer.money)) humanPlayer.money = 0;
    // console.log(`[BALANCE DEBUG] Updating display: ${playerMoney.textContent} -> $${humanPlayer.money}`);
    // Don't use || 2500 fallback - if money is undefined/0, show the actual value
    // This prevents masking real balance issues
    playerMoney.textContent = `$${humanPlayer.money}`;
  }

  // Don't check game end here - wait until casino closes (handled in closeCasinoBtn)
  // This prevents premature bankruptcy when player bets entire balance before game resolves
}

// Check if game should end (someone reached 10k, or all but one player bankrupt)
function checkGameEnd() {
  const winningAmount = 10000;

  // Prevent multiple game over overlays
  if (window.gameOverShown || !gameState.gameStarted) {
    return;
  }

  // Don't check game end while casino game is open (player may have bet all chips but game not finished)
  if (window.casinoGameOpen) {
    return;
  }

  let winner = null;
  let solventCount = 0;
  let lastSolvent = null;
  let humanBroke = null;

  for (const player of gameState.players) {
    // Eliminated players are out of the game - ignore them entirely
    if (player.eliminated) continue;

    if (!Number.isFinite(player.money)) player.money = 0;
    // Round money to 2 decimal places to avoid floating point issues
    player.money = Math.round(player.money * 100) / 100;

    if (player.money >= winningAmount) {
      winner = player;
      break;
    }

    if (player.money <= 0) {
      if (player.isHuman) {
        humanBroke = player;
      } else {
        // Fake players get kicked as soon as they go bankrupt
        eliminatePlayer(player);
      }
    } else {
      solventCount++;
      lastSolvent = player;
    }
  }

  if (winner) {
    window.gameOverShown = true;
    showGameOver(winner, true);
    return;
  }

  // Real player lost - in fake games they spectate while fake players finish
  if (humanBroke) {
    const othersRemain = gameState.players.some(p => p !== humanBroke && !p.eliminated && p.money > 0);
    if (gameState.isFakeGame && othersRemain) {
      window.humanLost = true;
      eliminatePlayer(humanBroke);
      showDefeatOverlay();
      return;
    }
    window.gameOverShown = true;
    showGameOver(humanBroke, false);
    return;
  }

  // Everyone is bankrupt
  if (solventCount === 0) {
    window.gameOverShown = true;
    const broke = gameState.players.find(p => p.money <= 0) || gameState.players[0];
    showGameOver(broke, false);
    return;
  }

  // Last player standing wins (only when more than one player total)
  if (solventCount === 1 && gameState.players.length > 1) {
    window.gameOverShown = true;
    showGameOver(lastSolvent, true, true);
  }
}

// Remove a bankrupt/eliminated player from the game (keeps array index stable for tokens)
function eliminatePlayer(player, reason = 'went bankrupt and was eliminated') {
  if (player.eliminated) return;
  player.eliminated = true;
  player.isBankrupt = true;
  player.properties = []; // Release properties back to the bank

  const playerIndex = gameState.players.indexOf(player);
  addAIMove(player.name, `${player.name} ${reason}`);

  // Remove their token from the 3D board
  const tokenData = playerTokenModels.find(t => t.playerIndex === playerIndex);
  if (tokenData && tokenData.model && board3DGroup) {
    board3DGroup.remove(tokenData.model);
  }
  const tokenIdx = playerTokenModels.findIndex(t => t.playerIndex === playerIndex);
  if (tokenIdx !== -1) {
    playerTokenModels.splice(tokenIdx, 1);
  }

  updatePlayersList();
  if (typeof updatePlayerViewIndicator === 'function') updatePlayerViewIndicator();
}

// Periodic checker that runs every 2 seconds to check if player reached 10k+
let gameEndInterval = null;

function startGameEndChecker() {
  // Clear any existing interval
  if (gameEndInterval) {
    clearInterval(gameEndInterval);
  }

  // Start checking every 2 seconds
  gameEndInterval = setInterval(() => {
    if (gameState.gameStarted && !window.gameOverShown) {
      checkGameEnd();
    }
  }, 2000);

  startAFKChecker();
}

function stopGameEndChecker() {
  if (gameEndInterval) {
    clearInterval(gameEndInterval);
    gameEndInterval = null;
  }
  stopAFKChecker();
}

// AFK kick: every player (human or AI) is kicked after 180s without activity
const AFK_LIMIT_MS = 180 * 1000;
let afkInterval = null;

function markPlayerActivity(playerIndex) {
  const p = gameState.players[playerIndex];
  if (p) p.lastActivity = Date.now();
}

function markLocalPlayerActivity() {
  const p = getLocalPlayer();
  if (p) p.lastActivity = Date.now();
}

// Track local input as activity for the AFK checker
['click', 'keydown', 'touchstart'].forEach(evt => {
  document.addEventListener(evt, markLocalPlayerActivity, { passive: true });
});

function startAFKChecker() {
  if (afkInterval) {
    clearInterval(afkInterval);
  }
  // Everyone starts with a fresh activity timestamp when the game begins
  const now = Date.now();
  gameState.players.forEach(p => { p.lastActivity = now; });
  afkInterval = setInterval(checkAFKPlayers, 1000);
}

function stopAFKChecker() {
  if (afkInterval) {
    clearInterval(afkInterval);
    afkInterval = null;
  }
}

function checkAFKPlayers() {
  if (!gameState.gameStarted || window.gameOverShown) return;
  const now = Date.now();

  for (const player of gameState.players) {
    if (!player || player.eliminated) continue;
    if (!Number.isFinite(player.lastActivity)) {
      player.lastActivity = now;
      continue;
    }
    if (now - player.lastActivity >= AFK_LIMIT_MS) {
      kickAFKPlayer(player);
    }
  }
}

function kickAFKPlayer(player) {
  const playerIndex = gameState.players.indexOf(player);
  if (playerIndex === -1 || player.eliminated) return;

  const localPlayer = getLocalPlayer();

  eliminatePlayer(player, 'was kicked for being inactive for 180+ seconds (AFK)');

  // Let other clients remove this player too
  if (gameState.gameMode === 'multiplayer') {
    sendToAll({
      type: 'PLAYER_ACTION',
      action: 'PLAYER_KICKED',
      playerIndex: playerIndex
    });
  }

  // If the local player was kicked while a casino minigame is open, close it
  // first so the balance syncs and no overlay is left hanging
  if (player === localPlayer && window.casinoGameOpen) {
    const closeCasinoBtn = document.getElementById('closeCasinoBtn');
    if (closeCasinoBtn) closeCasinoBtn.click();
  }

  // If it was the kicked player's turn, advance the turn so the game doesn't stall
  if (gameState.gameStarted && !window.gameOverShown &&
      gameState.players[gameState.currentPlayerIndex] === player && !isRolling) {
    // Close any open decision UI so a stale overlay can't softlock the game
    ['propertyOverlay', 'cardOverlay', 'taxOverlay', 'jailOverlay', 'jailPayOverlay'].forEach(id => {
      const el = document.getElementById(id);
      if (el && el.style.display !== 'none') el.style.display = 'none';
    });
    endTurn();
  }

  // If the local human was kicked, end the game for them
  if (player === localPlayer) {
    const othersRemain = gameState.players.some(p => p !== player && !p.eliminated && p.money > 0);
    if (gameState.isFakeGame && othersRemain) {
      window.humanLost = true;
      showDefeatOverlay();
    } else {
      window.gameOverShown = true;
      showGameOver(player, false);
    }
  }
}

// Show defeat overlay - fake players keep playing behind the blur, spectate mode
function showDefeatOverlay() {
  document.querySelectorAll('.defeat-overlay').forEach(el => el.remove());

  const overlay = document.createElement('div');
  overlay.className = 'defeat-overlay';
  overlay.style.cssText = `
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background: rgba(0, 0, 0, 0.45);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 5000;
  `;

  overlay.innerHTML = `
    <div style="background: rgba(26, 26, 46, 0.9); border: 2px solid rgba(255, 107, 107, 0.4); border-radius: 24px; padding: 48px 64px; text-align: center; backdrop-filter: blur(20px); max-width: 480px;">
      <h2 style="font-size: 2.5rem; font-weight: 800; margin-bottom: 16px; background: linear-gradient(135deg, #ff6b6b 0%, #ff4444 100%); -webkit-background-clip: text; -webkit-text-fill-color: transparent; background-clip: text;">
        GAME OVER
      </h2>
      <p style="color: rgba(255, 255, 255, 0.8); font-size: 1.15rem; margin-bottom: 32px;">
        You went bankrupt! The game continues without you.
      </p>
      <button onclick="location.reload()" style="padding: 16px 48px; background: rgba(255, 255, 255, 0.1); border: 1px solid rgba(255, 255, 255, 0.25); border-radius: 12px; color: white; font-size: 1.1rem; font-weight: 700; cursor: pointer;">
        Back to Lobby
      </button>
    </div>
  `;

  document.body.appendChild(overlay);
}

// Show game over UI
function showGameOver(winner, playerWon, lastStanding = false) {
  gameState.gameStarted = false;

  // Stop the periodic checker
  stopGameEndChecker();

  // Remove defeat overlay if spectating ended
  document.querySelectorAll('.defeat-overlay, .game-over-overlay').forEach(el => el.remove());

  const gameOverOverlay = document.createElement('div');
  gameOverOverlay.className = 'game-over-overlay';
  gameOverOverlay.style.cssText = `
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background: rgba(0, 0, 0, 0.9);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 5000;
  `;

  // Find the human player (non-AI)
  const humanPlayer = gameState.players.find(p => !p.isAI);
  const youWon = playerWon && humanPlayer && winner.name === humanPlayer.name;

  gameOverOverlay.innerHTML = `
    <div class="game-over-container" style="background: rgba(255, 255, 255, 0.05); border: 2px solid rgba(74, 158, 255, 0.3); border-radius: 24px; padding: 64px; max-width: 500px; text-align: center; backdrop-filter: blur(20px);">
      <h2 style="font-size: 3rem; font-weight: 800; margin-bottom: 16px; background: ${youWon ? 'linear-gradient(135deg, #3dd68c 0%, #00ff88 100%)' : 'linear-gradient(135deg, #ff6b6b 0%, #ff4444 100%)'}; -webkit-background-clip: text; -webkit-text-fill-color: transparent; background-clip: text;">
        ${youWon ? 'GAME OVER YOU WON!' : 'GAME OVER'}
      </h2>
      <p style="color: rgba(255, 255, 255, 0.8); font-size: 1.2rem; margin-bottom: 32px;">
        ${lastStanding ? `${winner.name} is the last player standing!` : playerWon ? `${winner.name} reached $10,000!` : `${winner.name} went bankrupt!`}
      </p>
      <div style="display: flex; gap: 16px; justify-content: center;">
        <button id="restartBtn" onclick="location.reload()" style="padding: 16px 48px; background: linear-gradient(135deg, #4a9eff 0%, #667eea 100%); border: none; border-radius: 12px; color: white; font-size: 1.1rem; font-weight: 700; cursor: pointer;">
          Play Again
        </button>
        <button id="lobbyBtn" onclick="location.reload()" style="padding: 16px 48px; background: rgba(255, 255, 255, 0.1); border: 1px solid rgba(255, 255, 255, 0.2); border-radius: 12px; color: white; font-size: 1.1rem; font-weight: 700; cursor: pointer;">
          Back to Lobby
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(gameOverOverlay);
}

// Load 3D player tokens onto the board (only loads tokens that are actually being used)
function loadPlayerTokens() {
  gameState.players.forEach((player, index) => {
    loadPlayerToken(player, index);
  });
}

function loadPlayerToken(player, index) {
  const fileExtension = player.model.split('.').pop().toLowerCase();
  let loader;

  if (fileExtension === 'fbx') {
    loader = new THREE.FBXLoader();
  } else {
    loader = new THREE.GLTFLoader();
  }

  loader.load(
    player.model,
    (object) => {
      const tokenModel = fileExtension === 'fbx' ? object : object.scene;

      // Different scale for different tokens based on their native size
      if (player.token === 'WhiteGirlIdle') {
        tokenModel.scale.set(0.00003, 0.00003, 0.00003); // One size bigger
      } else if (player.token === 'Helicopter') {
        tokenModel.scale.set(0.002, 0.002, 0.002); // Smaller helicopter
      } else if (player.token === 'Bentley') {
        tokenModel.scale.set(0.1, 0.1, 0.1); // Much larger Rolls Royce
      } else if (player.token === 'TopHat') {
        tokenModel.scale.set(0.1, 0.1, 0.1); // Much larger Top Hat
      } else if (player.token === 'Football') {
        tokenModel.scale.set(0.025, 0.025, 0.025); // Smaller Football
      } else if (player.token === 'Cheeseburger') {
        tokenModel.scale.set(0.5, 0.5, 0.5); // Larger Burger
      } else {
        tokenModel.scale.set(0.3, 0.3, 0.3); // For others (Shoe, Coffee)
      }

      // Position token at starting position (GO)
      const startPosition = getCellPosition(0);
      tokenModel.position.set(startPosition.x, 0.12, startPosition.z);
      
      // Rotate tokens to face the right direction
      if (player.token === 'WhiteGirlIdle') {
        tokenModel.rotation.y = Math.PI / 2; // Face forward (90 degrees)
      } else if (player.token === 'Shoe') {
        tokenModel.rotation.y = -Math.PI / 2; // Face east (-90 degrees)
        tokenModel.position.y = 0.2; // Raise a bit higher
      } else if (player.token === 'Football') {
        tokenModel.position.y = 0.2; // Raise a bit higher
      } else if (player.token === 'Helicopter') {
        tokenModel.rotation.y = 0; // Faces east by default, which is correct
        tokenModel.position.y = HELICOPTER_HOVER_Y; // Raise helicopter higher above the board
        tokenModel.renderOrder = 10;
        tokenModel.traverse((child) => {
          child.renderOrder = 10;
        });
      } else if (player.token === 'Cheeseburger') {
        tokenModel.position.y = 0.2; // Raise a bit higher
      } else if (player.token === 'Bentley') {
        tokenModel.rotation.y = -Math.PI / 2; // Face right
      }

      console.log(`Token ${player.token} positioned at:`, tokenModel.position.x, tokenModel.position.y, tokenModel.position.z);
      
      // Ensure materials are properly loaded for FBX models to fix wireframe issue
      if (fileExtension === 'fbx') {
        tokenModel.traverse((child) => {
          if (child.isMesh) {
            if (!child.material || Array.isArray(child.material)) {
              child.material = new THREE.MeshStandardMaterial({
                color: 0xffcccc,
                side: THREE.DoubleSide
              });
            }
          }
        });
      }

      // Add to board group
      board3DGroup.add(tokenModel);

      // Set up animation mixer for all models (both FBX and GLTF)
      let mixer = null;
      let animations = {};

      // Handle animations for all model types
      if (object.animations && object.animations.length > 0) {
        mixer = new THREE.AnimationMixer(tokenModel);
        
        // console.log(`[ANIMATION DEBUG] Found ${object.animations.length} animations for ${player.token}`);
        
        object.animations.forEach((clip) => {
          // console.log(`[ANIMATION DEBUG] Animation clip: ${clip.name}, duration: ${clip.duration}, tracks: ${clip.tracks.length}`);
          
          // For female character, rename to Idle
          if (player.token === 'WhiteGirlIdle') {
            const idleClip = clip.clone();
            idleClip.name = 'Idle';
            const idleAction = mixer.clipAction(idleClip);
            idleAction.timeScale = 1.0; // Normal idle animation speed
            animations['Idle'] = idleAction;
            // console.log(`[ANIMATION DEBUG] Created Idle action for ${player.name}, tracks: ${idleClip.tracks.length}`);
          } else if (player.token === 'Helicopter') {
            // For helicopter, speed up rotor animations significantly
            const action = mixer.clipAction(clip);
            action.timeScale = 3.0; // Speed up rotor animation for smoother, faster spin
            action.play();
            animations[clip.name] = action;
          } else {
            // For other models, play all built-in animations (rotors, wheels, etc.)
            const action = mixer.clipAction(clip);
            action.play();
            animations[clip.name] = action;
          }
        });

        // For female character, play idle by default
        if (player.token === 'WhiteGirlIdle' && animations['Idle']) {
          animations['Idle'].setLoop(THREE.LoopRepeat);
          animations['Idle'].clampWhenFinished = false;
          animations['Idle'].reset();
          animations['Idle'].play();
        }
      } else {
        // Only create mixer for models that actually need animations
        if (player.token === 'WhiteGirlIdle' || player.token === 'Helicopter') {
          mixer = new THREE.AnimationMixer(tokenModel);
        }
      }

      // Store mixer and animations (even if empty)
      playerAnimations[index] = { mixer, animations, currentAction: 'idle' };
      
      // Set up animations for specific tokens
      if (player.token === 'Helicopter') {
        const animData = playerAnimations[index];
        animData.isHovering = true;
        animData.hoverStartTime = Date.now();
        animData.hoverBaseY = tokenModel.position.y;
        animData.isMoving = false;
      } else if (player.token === 'Cheeseburger' || player.token === 'CoffeeCup' || player.token === 'Shoe' || player.token === 'TopHat') {
        // Hopping animation for these tokens
        const animData = playerAnimations[index];
        animData.isHopping = true;
        animData.hopStartTime = Date.now();
        animData.hopBaseY = tokenModel.position.y;
        animData.isMoving = false;
      } else if (player.token === 'Football') {
        // Football throw animation
        const animData = playerAnimations[index];
        animData.isThrowing = false;
        animData.throwBaseY = tokenModel.position.y;
      }

      playerTokenModels.push({
        model: tokenModel,
        playerIndex: index,
        position: 0,
        player: player
      });

      // Load walk model if available for female character
      if (player.walkModel) {
        loadWalkModel(player, index, tokenModel);
      }
    },
    undefined,
    (error) => {
      // Create fallback cube
      const geometry = new THREE.BoxGeometry(0.5, 0.5, 0.5);
      const material = new THREE.MeshStandardMaterial({ color: 0x7ab8c4 });
      const tokenModel = new THREE.Mesh(geometry, material);

      const startPosition = getCellPosition(0);
      tokenModel.position.set(startPosition.x, 0.5, startPosition.z);

      board3DGroup.add(tokenModel);
      playerTokenModels.push({
        model: tokenModel,
        playerIndex: index,
        position: 0
      });
    }
  );
}

function loadWalkModel(player, index, baseModel) {
  const loader = new THREE.FBXLoader();
  loader.load(
    player.walkModel,
    (object) => {
      const walkModel = object;

      // Store walk animations with different names to avoid conflict
      if (playerAnimations[index]) {
        walkModel.animations.forEach((clip) => {
          // Rename walk animation to avoid conflict with idle
          const walkClip = clip.clone();
          walkClip.name = 'Walk';
          const walkAction = playerAnimations[index].mixer.clipAction(walkClip, baseModel);
          walkAction.timeScale = 2.5; // Much faster walk animation speed
          playerAnimations[index].animations['Walk'] = walkAction;
        });
      }

      console.log(`Loaded walk model for ${player.name}`);
    },
    undefined,
    (error) => {
      console.error(`Error loading walk model for ${player.name}:`, error);
    }
  );
}

function switchAnimation(playerIndex, animationType) {
  const player = gameState.players[playerIndex];

  // Play/stop token sound based on animation type (moved before animation check)
  if (player) {
    if (animationType === 'walk') {
      playTokenSound(player.token);
    } else if (animationType === 'idle') {
      stopTokenSound(player.token);
    }
  }

  const animData = playerAnimations[playerIndex];
  if (!animData || !animData.mixer) {
    console.log(`No animation data for player ${playerIndex}`);
    return;
  }

  // Special handling for helicopter
  if (player && player.token === 'Helicopter') {
    if (animationType === 'walk') {
      animData.isMoving = true;
      animData.moveStartTime = Date.now();
    } else if (animationType === 'idle') {
      animData.isMoving = false;
      animData.hoverStartTime = Date.now(); // Reset hover timing
      animData.hoverBaseY = getTokenBoardY(player, player.position);
    }
    return; // Don't process standard animation switching for helicopter
  }

  // Special handling for hopping tokens
  if (player && (player.token === 'Cheeseburger' || player.token === 'CoffeeCup' || player.token === 'Shoe' || player.token === 'TopHat')) {
    if (animationType === 'walk') {
      animData.isMoving = true;
      animData.moveStartTime = Date.now();
    } else if (animationType === 'idle') {
      animData.isMoving = false;
      animData.hopStartTime = Date.now(); // Reset hop timing
    }
    return;
  }

  // Special handling for football
  if (player && player.token === 'Football') {
    if (animationType === 'walk') {
      animData.isThrowing = true;
      animData.throwStartTime = Date.now();
    } else if (animationType === 'idle') {
      animData.isThrowing = false;
    }
    return;
  }

  const targetAction = animationType === 'walk' ? 'Walk' : 'Idle';
  
  // If already playing the same animation, don't reset it
  if (animData.currentAction === targetAction) {
    return;
  }

  // Find the action
  const newAction = animData.animations[targetAction];

  // console.log(`Switching player ${playerIndex} to ${animationType}, action:`, newAction ? 'found' : 'NOT FOUND');

  if (newAction) {
    // Cross-fade from current animation to new one to prevent T-pose
    const currentAction = animData.animations[animData.currentAction];
    
    if (currentAction && animData.currentAction !== targetAction) {
      currentAction.fadeOut(0.01); // Very fast fade out over 10ms
      currentAction.stop(); // Explicitly stop the current animation
    }
    
    // Start new action with fade in
    newAction.reset();
    newAction.fadeIn(0.01); // Very fast fade in over 10ms
    newAction.play();
    animData.currentAction = targetAction;
    
    // Play high heels walking sound for female character when starting to walk
    if (animationType === 'walk') {
      const player = gameState.players[playerIndex];
      if (player && player.token === 'WhiteGirlIdle') {
        playHighHeelsWalkSound();
      }
    } else if (animationType === 'idle') {
      // Stop high heels walking sound when switching to idle
      stopHighHeelsWalkSound();
    }
  } else {
    // No animation found - that's okay, just update currentAction
    animData.currentAction = targetAction;
  }
}

// Get 3D position for a board cell
function getCellPosition(cellIndex) {
  const cell = boardCells.find(c => c.index === cellIndex % 40);
  if (cell) {
    return { x: cell.x, z: cell.z };
  }
  return { x: 0, z: 0 };
}

function getTokenBoardY(player, boardPosition) {
  if (!player) return 0.12;
  const pos = ((boardPosition % 40) + 40) % 40;
  if (player.token === 'Helicopter') {
    if (pos === COUNTY_FAIR_POSITION) {
      return countyFairWheelTopWorldY + HELICOPTER_COUNTY_FAIR_CLEARANCE;
    }
    return HELICOPTER_HOVER_Y;
  }
  if (player.token === 'Shoe' || player.token === 'Football' || player.token === 'Cheeseburger') {
    return 0.2;
  }
  return 0.12;
}

function setHelicopterHoverHeight(playerIndex, boardPosition) {
  const player = gameState.players[playerIndex];
  const animData = playerAnimations[playerIndex];
  if (!player || player.token !== 'Helicopter' || !animData) return;
  animData.hoverBaseY = getTokenBoardY(player, boardPosition);
}

// Move player token to new position
function movePlayerToken(playerIndex, newPosition) {
  const tokenData = playerTokenModels.find(t => t.playerIndex === playerIndex);
  if (tokenData) {
    const position = getCellPosition(newPosition);
    const player = gameState.players[playerIndex];
    const tokenY = getTokenBoardY(player, newPosition);
    tokenData.model.position.set(position.x, tokenY, position.z);
    tokenData.position = newPosition;
    setHelicopterHoverHeight(playerIndex, newPosition);
    // Also update the player's position
    if (player) {
      player.position = newPosition;
    }
  }
}

// Teleport current player to Horseback Riding square (position 38)
function teleportToHorsebackRiding() {
  if (!gameState.gameStarted) {
    console.log('Game must be started first');
    return;
  }

  const playerIndex = gameState.currentPlayerIndex;
  const player = gameState.players[playerIndex];
  if (!player) {
    console.log('No current player found');
    return;
  }

  const oldPosition = player.position;
  const newPosition = 38; // Horseback Riding position

  console.log(`Teleporting ${player.name} from position ${oldPosition} to 38 (Horseback Riding)`);

  // Update player position
  player.position = newPosition;

  // Move the 3D token
  movePlayerToken(playerIndex, newPosition);

  // Trigger the tile landing event
  handleLanding(player, newPosition, false);
}

// Expose teleport function to window for console access
window.teleportToHorsebackRiding = teleportToHorsebackRiding;

// Add keyboard shortcut (Ctrl+H)
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key === 'h') {
    e.preventDefault();
    teleportToHorsebackRiding();
  }
});

// Animate football throw in arc directly to destination
function animateFootballThrow(playerIndex, oldPosition, newPosition, callback) {
  const tokenData = playerTokenModels.find(t => t.playerIndex === playerIndex);
  if (!tokenData) {
    console.log(`No token data for player ${playerIndex}`);
    if (callback) callback();
    return;
  }

  const player = gameState.players[playerIndex];
  const startPos = getCellPosition(oldPosition);
  const endPos = getCellPosition(newPosition);
  const startY = getTokenBoardY(player, oldPosition);
  const endY = getTokenBoardY(player, newPosition);

  // Calculate arc parameters
  const distance = Math.sqrt(
    Math.pow(endPos.x - startPos.x, 2) +
    Math.pow(endPos.z - startPos.z, 2)
  );
  const arcHeight = Math.max(2, distance * 0.5); // Higher arc for longer throws
  const duration = Math.max(1000, distance * 300); // Adjust duration based on distance

  const startTime = Date.now();

  // Play whoosh sound
  playTokenSound(player.token);

  function animate() {
    const elapsed = Date.now() - startTime;
    const progress = Math.min(elapsed / duration, 1);

    // Linear interpolation for X and Z
    tokenData.model.position.x = startPos.x + (endPos.x - startPos.x) * progress;
    tokenData.model.position.z = startPos.z + (endPos.z - startPos.z) * progress;

    // Parabolic arc for Y (height)
    const arcProgress = Math.sin(progress * Math.PI); // 0 -> 1 -> 0
    tokenData.model.position.y = startY + (endY - startY) * progress + arcHeight * arcProgress;

    // Spiral rotation during flight
    const spiralSpeed = 20;
    tokenData.model.rotation.x = progress * spiralSpeed;
    tokenData.model.rotation.z = progress * (spiralSpeed * 0.5);
    tokenData.model.rotation.y = progress * (spiralSpeed * 1.5);

    // Camera follows token
    orbitControls.enabled = false;
    threeCamera.position.set(
      tokenData.model.position.x,
      tokenData.model.position.y + 0.5,
      tokenData.model.position.z + 0.3
    );
    threeCamera.lookAt(tokenData.model.position);
    threeCamera.updateProjectionMatrix();

    if (progress < 1) {
      requestAnimationFrame(animate);
    } else {
      // Land at final position
      tokenData.model.position.set(endPos.x, endY, endPos.z);
      tokenData.model.rotation.set(0, 0, 0);
      tokenData.position = newPosition;
      player.position = newPosition;
      setHelicopterHoverHeight(playerIndex, newPosition);

      // Stop whoosh sound
      stopTokenSound(player.token);

      if (callback) callback();
    }
  }

  animate();
}

// Animate player movement between cells (continuous smooth movement following board perimeter)
function animatePlayerMovement(playerIndex, oldPosition, newPosition, callback, reverse = false) {
  const tokenData = playerTokenModels.find(t => t.playerIndex === playerIndex);
  if (!tokenData) {
    console.log(`No token data for player ${playerIndex}`);
    // Make sure the camera/controls aren't left locked by a dice roll
    orbitControls.enabled = true;
    setTopDownCamera();
    if (callback) callback();
    return;
  }

  const player = gameState.players[playerIndex];

  // Special handling for football - throw in arc directly to destination
  if (player && player.token === 'Football') {
    animateFootballThrow(playerIndex, oldPosition, newPosition, callback);
    return;
  }

  // console.log(`Moving player ${playerIndex} from ${oldPosition} to ${newPosition}`);

  // Store original camera position
  const originalCameraPos = threeCamera.position.clone();
  const originalCameraLook = new THREE.Vector3(0, 0, 0);

  // Calculate number of steps (wrap around board)
  let steps;
  if (reverse) {
    // Calculate steps going backwards
    steps = oldPosition - newPosition;
    if (steps < 0) steps += 40;
  } else {
    // Calculate steps going forward
    steps = newPosition - oldPosition;
    if (steps < 0) steps += 40;
  }

  // console.log(`Steps to move: ${steps}`);

  // Build path following board perimeter
  const path = [];
  for (let i = 0; i <= steps; i++) {
    let cellIndex;
    if (reverse) {
      cellIndex = (oldPosition - i + 40) % 40;
    } else {
      cellIndex = (oldPosition + i) % 40;
    }
    const pos = getCellPosition(cellIndex);
    path.push({ x: pos.x, z: pos.z, index: cellIndex });

    // GO money removed - no longer collecting $200 for passing or landing on GO
  }

  const totalDuration = steps * 700; // 700ms per step for slower movement
  const startTime = Date.now();

  // Calculate initial direction
  const firstPos = path[0];
  const lastPos = path[path.length - 1];
  const dx = lastPos.x - firstPos.x;
  const dz = lastPos.z - firstPos.z;
  const angle = Math.atan2(dx, dz);
  tokenData.model.rotation.y = angle;
  
  function animate() {
    const elapsed = Date.now() - startTime;
    const progress = Math.min(elapsed / totalDuration, 1);
    
    // Calculate current position along path - use linear progress for constant speed
    const totalDistance = steps;
    const currentDistance = progress * totalDistance;
    const currentIndex = Math.floor(currentDistance);
    const nextIndex = Math.min(currentIndex + 1, path.length - 1);
    const segmentProgress = currentDistance - currentIndex;
    
    if (currentIndex < path.length - 1) {
      const currentPos = path[currentIndex];
      const nextPos = path[nextIndex];
      
      tokenData.model.position.x = currentPos.x + (nextPos.x - currentPos.x) * segmentProgress;
      tokenData.model.position.z = currentPos.z + (nextPos.z - currentPos.z) * segmentProgress;

      const movingPlayer = gameState.players[playerIndex];
      const startY = getTokenBoardY(movingPlayer, currentPos.index);
      const endY = getTokenBoardY(movingPlayer, nextPos.index);
      const interpolatedY = startY + (endY - startY) * segmentProgress;
      tokenData.model.position.y = interpolatedY;
      if (playerAnimations[playerIndex]) {
        playerAnimations[playerIndex].hoverBaseY = interpolatedY;
      }
      
      // Update rotation to face direction of movement
      const segDx = nextPos.x - currentPos.x;
      const segDz = nextPos.z - currentPos.z;
      if (Math.abs(segDx) > 0.01 || Math.abs(segDz) > 0.01) {
        const calculatedAngle = Math.atan2(segDx, segDz);
        
        // Helicopter and shoe face east by default with different initial rotations
        // Helicopter: 0 rotation faces east
        // Shoe: -PI/2 rotation faces east
        const player = gameState.players[playerIndex];
        if (player && player.token === 'Helicopter') {
          // Subtract PI/2 because helicopter faces east (0) but atan2(0,+) = 0 for north
          tokenData.model.rotation.y = calculatedAngle - Math.PI / 2;
        } else if (player && player.token === 'Shoe') {
          // Shoe has -PI/2 initial rotation to face east, so adjust accordingly
          tokenData.model.rotation.y = calculatedAngle - Math.PI / 2;
        } else {
          tokenData.model.rotation.y = calculatedAngle;
        }
      }
      
      // Camera follows token (very close zoom - disable controls)
      orbitControls.enabled = false;
      threeCamera.position.set(tokenData.model.position.x, tokenData.model.position.y + 0.3, tokenData.model.position.z + 0.1);
      threeCamera.lookAt(tokenData.model.position);
      threeCamera.updateProjectionMatrix();
    }
    
    if (progress < 1) {
      requestAnimationFrame(animate);
    } else {
      // Ensure the model is exactly at the final position
      const finalPos = path[path.length - 1];
      const landingPlayer = gameState.players[playerIndex];
      tokenData.model.position.x = finalPos.x;
      tokenData.model.position.z = finalPos.z;
      tokenData.model.position.y = getTokenBoardY(landingPlayer, newPosition);
      setHelicopterHoverHeight(playerIndex, newPosition);
      
      // Done - switch to idle immediately
      const finalCell = boardCells.find(c => c.index === newPosition % 40);
      // console.log(`Movement complete for player ${playerIndex}, landed on: ${finalCell ? finalCell.tile.name : 'unknown'}`);
      switchAnimation(playerIndex, 'idle');
      
      // Re-enable dice button if player can roll again (doubles) - DISABLED
      
      // Wait 2 seconds to show idle animation, then return camera and show UI
      setTimeout(() => {
        // Return camera to top-down view
        setTopDownCamera();
        orbitControls.enabled = true;

        if (callback) callback();
      }, 2000);
    }
  }
  
  animate();
}

// ===== DICE ROLLING =====
rollDiceBtn.addEventListener('click', () => {
  // Unlock audio on first dice roll
  const unlockAudio = new Audio();
  unlockAudio.play().catch(() => {});

  if (!gameState.gameStarted) return;

  const currentPlayer = gameState.players[gameState.currentPlayerIndex];

  // Don't allow rolling if AI's turn
  if (currentPlayer.isAI) {
    console.log(`Cannot roll - it is ${currentPlayer.name}'s turn`);
    return;
  }

  // In multiplayer mode, only allow rolling if it's the local player's turn
  if (gameState.gameMode === 'multiplayer') {
    const localPlayerIndex = Number.isFinite(gameState.myPlayerIndex) ? gameState.myPlayerIndex : (gameState.isHost ? 0 : 1);
    if (gameState.currentPlayerIndex !== localPlayerIndex) {
      console.log('Cannot roll - it is not your turn');
      return;
    }
  }

  // Don't allow rolling if it's not the human player's turn
  if (!currentPlayer.isHuman) {
    console.log('Cannot roll - it is not your turn');
    return;
  }

  // Don't allow rolling if in jail (must pay first)
  if (currentPlayer.isInJail) {
    console.log('Cannot roll - you are in jail, showing pay UI');
    // Only show jail pay overlay if actually on jail square (position 10)
    if (currentPlayer.position === 10) {
      document.getElementById('jailPayOverlay').style.display = 'flex';
    } else {
      console.log('Player is in jail but not on jail square - showing regular jail UI');
      showJailOptionsUI();
    }
    return;
  }

  // Disable button while rolling
  rollDiceBtn.disabled = true;

  // Only use 3D dice
  if (diceLoaded) {
    roll3DDice();
  } else {
    console.log('Dice model not loaded yet');
    rollDiceBtn.disabled = false;
  }
});

// ===== CAROUSEL SYSTEM =====
const baseImages = [
  'Images/1.png',
  'Images/baccaratsmiling.jpg',
  'Images/screenshot_2024-12-12_033702.png',
  'Images/raidersimage.png',
  'Images/230613231941-04-knights-stanley-cup-061323.jpg',
  'Images/9b.jpg',
  'Images/crapssmiling.jpg',
  'Images/HelicopterRidesNight.jpg',
  'Images/LVACES.jpg',
  'Images/LVTheater.jpg',
  'Images/LasVegasSphere.jpg',
  'Images/las_vegas_strip_map_blog.jpg',
  'Images/PIX-1-Exosphere-Architecture.jpg',
  'Images/pokersmiling.jpg',
  'Images/ResortsWorldTheater.jpg',
  'Images/ShrinersChildrens-18-hole-2022.jpg',
  'Images/SpeedVegasOffroading.jpg',
  'Images/welcome_fabulous_las_vegas_sign.jpg',
  'Images/MGM Models.png',
  'Images/slotssmiling.jpg',
  'Images/wynn_2_2.jpg',
  'Images/cashin.jpg',
  'Images/bellagio.jpg',
  'Images/kidsquest.jpg',
  'Images/cityracing.jpg',
  'Images/cosmopolitan.jpg',
  'Images/eater_vegas_large.jpg',
  'Images/hq720.jpg',
  'Images/santafecasino.jpg',
  'Images/blackjacksmiling.jpg',
  'Images/themirage.jpg',
  'Images/thesphere.jpg',
  'Images/welcome_caesars_palace.jpg',
  'Images/01je2cjc09h0eq0z3pgh.webp',
  'Images/17509129_web1_INMATE-WHISPERER-FEB28-23__001-1.webp',
  'Images/11929141633_b4ab5fd45e_k.webp',
  'Images/Adele-Slams-Fan-Who-Yelled-Pride-Sucks-During-Concert-02.webp',
  'Images/BetMGM.jpg',
  'Images/las_vegas_motor_speedway.webp',
  'Images/tigetwoods.avif',
  'Images/minus_1x_1.webp',
  'Images/berry_1.webp',
  'Images/las_vegas_elopement_wedding_champagne_pop.webp',
  'Images/unnamed_1.png',
  'Images/helicopters.webp',
  'Images/house_of_blues_sunset.webp',
  'Images/yellow_light_bulb.jpg',
  'Images/tennis.jpg',
  'Images/county_fair.png'
];

const casinoGameImages = [
  'Images/baccarat_photo.webp',
  'Images/poker_photo.jpg',
  'Images/poker_photo_2.jpg',
  'Images/roulette_photo.jpg',
  'Images/blackjack_photo.jpg'
];

// Images that are hotel/casino properties (need casino game images after them)
const hotelCasinoImages = [
  'Images/LasVegasSphere.jpg',
  'Images/Wynn_2_(2).jpg',
  'Images/bellagio.jpg',
  'Images/cosmopolitan.jpg',
  'Images/santafecasino.jpg',
  'Images/themirage.jpg',
  'Images/thesphere.jpg',
  'Images/welcome-to-caesars-palace.jpg'
];

let carouselImageList = [];
let currentCarouselIndex = 0;
let carouselPlane = null;
let carouselTexture = null;
let carouselInterval = null;
let isCarouselVisible = false;
let failedImages = new Set();
let nextTexture = null;
let textureLoader = null;

function encodeCarouselPath(path) {
  // Absolute URLs (e.g. R2 links) are used as-is
  if (/^https?:\/\//.test(path)) {
    return path;
  }

  // Normalize path to start with /
  let normalizedPath = path.startsWith('/') ? path : '/' + path;
  
  // Split path and encode each segment except the first
  const segments = normalizedPath.split('/');
  const encodedSegments = segments.map((segment, index) => {
    return index === 0 ? segment : encodeURIComponent(segment);
  });
  
  return encodedSegments.join('/');
}

function buildCarouselImageList() {
  carouselImageList = [];
  let casinoImageIndex = 0;

  baseImages.forEach((image) => {
    carouselImageList.push(image);
    
    // Add casino game image after hotel/casino properties
    if (hotelCasinoImages.includes(image)) {
      carouselImageList.push(casinoGameImages[casinoImageIndex % casinoGameImages.length]);
      casinoImageIndex++;
    }
  });
}

function createCarouselPlane() {
  if (!threeScene) return;
  
  textureLoader = new THREE.TextureLoader();
  
  // Create plane geometry - fills center without touching property squares
  const geometry = new THREE.PlaneGeometry(6.5, 6.5);
  
  // Create initial material with placeholder
  const material = new THREE.MeshBasicMaterial({
    color: 0xffffff
  });
  
  carouselPlane = new THREE.Mesh(geometry, material);
  carouselPlane.rotation.x = -Math.PI / 2; // Flat on board
  carouselPlane.position.y = tileHeight / 2 + 0.02; // Just above board surface
  carouselPlane.visible = false;
  
  board3DGroup.add(carouselPlane);
  
  console.log('Carousel plane created');
}

function loadCarouselTexture(imagePath, callback) {
  const encodedPath = encodeCarouselPath(imagePath);
  const fullUrl = encodedPath; // Use local path

  // Fallback R2 URL for MGM Models image
  const r2Fallback = imagePath === 'Images/MGM Models.png'
    ? 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Images/MGM%20Models.png'
    : null;

  // Create a new TextureLoader with CORS enabled for R2 URLs
  const loader = new THREE.TextureLoader();
  loader.crossOrigin = 'anonymous';

  loader.load(
    fullUrl,
    (texture) => {
      // Use higher quality filtering for carousel images
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.magFilter = THREE.LinearFilter;
      texture.anisotropy = 16;
      callback(null, texture);
    },
    undefined,
    (error) => {
      // Try R2 fallback if available
      if (r2Fallback) {
        loader.load(
          r2Fallback,
          (texture) => {
            texture.minFilter = THREE.LinearMipmapLinearFilter;
            texture.magFilter = THREE.LinearFilter;
            texture.anisotropy = 16;
            callback(null, texture);
          },
          undefined,
          (fallbackError) => {
            callback(fallbackError, null);
          }
        );
      } else {
        callback(error, null);
      }
    }
  );
}

function updateCarouselPlane() {
  if (!carouselPlane || !textureLoader) return;
  
  const imagePath = carouselImageList[currentCarouselIndex];
  
  loadCarouselTexture(imagePath, (error, texture) => {
    if (error) {
      console.log('Failed to load carousel image, skipping to next');
      failedImages.add(imagePath);
      currentCarouselIndex = (currentCarouselIndex + 1) % carouselImageList.length;
      updateCarouselPlane();
      return;
    }
    
    if (carouselTexture) {
      carouselTexture.dispose();
    }
    
    carouselTexture = texture;
    carouselPlane.material.map = carouselTexture;
    carouselPlane.material.needsUpdate = true;
    carouselPlane.visible = true;
  });
}

function startCarouselAnimation() {
  stopCarouselAnimation();
  
  carouselInterval = setInterval(() => {
    currentCarouselIndex = (currentCarouselIndex + 1) % carouselImageList.length;
    
    // Skip failed images
    while (failedImages.has(carouselImageList[currentCarouselIndex])) {
      currentCarouselIndex = (currentCarouselIndex + 1) % carouselImageList.length;
    }
    
    updateCarouselPlane();
  }, 3000);
}

function stopCarouselAnimation() {
  if (carouselInterval) {
    clearInterval(carouselInterval);
    carouselInterval = null;
  }
}

function showCarousel() {
  if (carouselPlane) {
    carouselPlane.visible = true;
    isCarouselVisible = true;
    currentCarouselIndex = 0;
    updateCarouselPlane();
    startCarouselAnimation();
  }
}

function hideCarousel() {
  if (carouselPlane) {
    carouselPlane.visible = false;
    isCarouselVisible = false;
    stopCarouselAnimation();
  }
}

// Initialize carousel
buildCarouselImageList();

// ===== THREE.JS SETUP =====
let threeScene, threeCamera, threeRenderer, orbitControls;
let physicsWorld;
let diceModel1, diceBody1;
let diceModel2, diceBody2;
let diceLoaded = false;
let isRolling = false;
let playerTokenModels = [];
let board3DGroup; // Group to hold the 3D board
let boardCells = []; // Store cell positions for token placement

// AI spectator view (second viewport + minigame display)
let spectatorRenderer = null;
let spectatorCamera = null;
let spectatorGameDriver = null;

const tileSize = 0.7;
const gap = 0.03;
const tileHeight = 0.12;
const step = 0.73;
const COUNTY_FAIR_POSITION = 24;
const HELICOPTER_HOVER_Y = 0.5;
const HELICOPTER_COUNTY_FAIR_CLEARANCE = 0.22;
let countyFairWheelTopWorldY = 1.15;
let boardConfig = [];

// Board configuration - defined once at startup
boardConfig = [
  { name: 'GO', type: 'corner', position: 0, videos: [] },
  { name: 'Las Vegas Raiders', type: 'property', color: '#8B4513', price: 140, position: 1, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/LVRaidersVid.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/LVRaiders%202.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/LVRaiders%203.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/LVRaiders%204.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/LVRaiders%205.mp4'], address: '3333 Al Davis Way, Las Vegas, NV 89118', rent: [38, 77, 220, 605, 825, 1045] },
  { name: 'Community Cards', type: 'community-chest', position: 2, videos: [] },
  { name: 'Las Vegas Grand Prix', type: 'property', color: '#8B4513', price: 120, position: 3, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/LV%20Grand%20Prix.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/LV%20Grand%20Prix%20End.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/LV%20Grand%20Prix%20Race.mp4'], address: '7000 Las Vegas Blvd N, Las Vegas, NV 89115', rent: [33, 66, 198, 550, 770, 990] },
  { name: 'Income Tax', type: 'tax', amount: 150, position: 4, videos: [], image: '' },
  { name: 'Las Vegas Monorail', type: 'railroad', price: 150, position: 5, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Las%20Vegas%20Monorail1.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Las%20Vegas%20Monorail2.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Monorail.mp4'], address: '2535 S Las Vegas Blvd, Las Vegas, NV 89109', rent: [28, 55, 110, 220] },
  { name: 'Speed Vegas Off Roading', type: 'property', color: '#87CEEB', price: 150, position: 6, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Offroading%201.mp4'], address: '14200 S Las Vegas Blvd, Las Vegas, NV 89054', rent: [28, 55, 165, 495, 687, 825] },
  { name: 'Chance', type: 'chance', position: 7, videos: [] },
  { name: 'Las Vegas Golden Knights', type: 'property', color: '#87CEEB', price: 165, position: 8, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/LV%20GKnights%201.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/LV%20GKnights%202.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/LV%20GKnights%203.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/LV%20Golden%20Knights.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/LV%20Golden%20Knights%202.mp4'], address: '3780 S Las Vegas Blvd, Las Vegas, NV 89158', rent: [31, 61, 181, 544, 770, 935] },
  { name: 'Maverick Helicopter Rides', type: 'property', color: '#87CEEB', price: 192, position: 9, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/MavHeli%201.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/MavHeli%202.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/MavHeli%203.mp4'], address: '6075 S Las Vegas Blvd, Las Vegas, NV 89119', rent: [35, 71, 214, 638, 880, 1045] },
  { name: 'JAIL', type: 'corner', position: 10, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Imgoingtojail.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Jailclip4.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Jailclip5.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/jailclip6.mp4_1743296163946.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Jailmoment2%28cropped%29.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/jailmoment3%28cropped%29.mp4'] },
  { name: 'Brothel', type: 'property', color: '#FF69B4', price: 120, position: 11, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/BrothelVid.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Brothel3.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Brothel4.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/brothelVideo5.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/BrothelVid5.mp4'], address: 'Nevada Brothel', rent: [22, 44, 132, 396, 550, 660] },
  { name: 'Electric Company', type: 'utility', price: 100, position: 12, videos: [], image: 'Images/yellow_light_bulb.jpg', address: 'Las Vegas, NV', rent: [20] },
  { name: 'Venetian', type: 'property', color: '#FF69B4', price: 210, position: 13, isCasino: true, casinoGame: 'baccarat', purchaseLabel: 'Buy Penthouse', videos: [], address: '3355 S Las Vegas Blvd, Las Vegas, NV 89109', rent: [38, 77, 231, 693, 962, 1155] },
  { name: 'Las Vegas Monorail', type: 'railroad', price: 150, position: 14, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Las%20Vegas%20Monorail1.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Las%20Vegas%20Monorail2.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Monorail.mp4'], address: '2535 S Las Vegas Blvd, Las Vegas, NV 89109', rent: [28, 55, 110, 220] },
  { name: 'Bellagio', type: 'property', color: '#FFA500', price: 240, position: 15, isCasino: true, casinoGame: 'blackjack', purchaseLabel: 'Buy Penthouse', videos: [], address: '3600 S Las Vegas Blvd, Las Vegas, NV 89115', rent: [44, 88, 264, 792, 1100, 1320] },
  { name: 'Las Vegas Aces', type: 'property', color: '#FFA500', price: 180, position: 16, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/WNBAHL2.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/WNBAHL3.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/WNBAHL4.mp4'], address: '3950 S Las Vegas Blvd, Las Vegas, NV 89119', rent: [33, 66, 198, 594, 825, 990] },
  { name: 'Community Cards', type: 'community-chest', position: 17, videos: [] },
  { name: 'Santa Fe Hotel and Casino', type: 'property', color: '#FF0000', price: 156, position: 18, isCasino: true, casinoGame: 'poker', purchaseLabel: 'Buy Penthouse', videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/RecentVideos/kidsquest%201.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/RecentVideos/kidsquest%202.mp4'], address: '4949 N Rancho Dr, Las Vegas, NV 89130', rent: [29, 57, 171, 514, 715, 858] },
  { name: 'Resorts World Theatre', type: 'property', color: '#FF0000', price: 210, position: 19, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Resorts%20World%20Theatre1.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Resorts%20World%20Theatre2.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Resorts%20World%20Theatre3.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Resorts%20World%20Theatre4.mp4'], address: '3000 S Las Vegas Blvd, Las Vegas, NV 89109', rent: [38, 77, 231, 693, 962, 1155] },
  { name: 'FREE PARKING', type: 'corner', position: 20, videos: [] },
  { name: 'Hard Rock Hotel', type: 'property', color: '#FFFF00', price: 168, position: 21, isCasino: true, casinoGame: 'roulette', purchaseLabel: 'Buy Penthouse', videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/RecentVideos/HardRock%20MagicMike.mp4'], address: '3400 S Las Vegas Blvd, Las Vegas, NV 89109', rent: [34, 67, 201, 605, 840, 1008] },
  { name: 'Chance', type: 'chance', position: 22, videos: [] },
  { name: 'Shriners Children\'s Open', type: 'property', color: '#FFFF00', price: 192, position: 23, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Shriners%201.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Shriners%203.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Shriners%204.mp4'], address: '1700 Village Center Circle Las Vegas NV 89134', rent: [35, 71, 214, 638, 880, 1045] },
  { name: 'County Fair', type: 'property', color: '#FFFF00', price: 180, position: 24, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/KHAOS%20KMG%20Afterburner%20POV%20Clark%20county%20fair_35_45.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/YTDown.com_Shorts_CRAZY-carnival-ride-fun-exciting-statefa_Media_H-IcVGpmpwE_001_1080p.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/CountyFair%201.mp4'], model: 'Models/Ferris Wheel/countyfairferrisWheel.glb', address: 'Clark County Fairgrounds, Las Vegas, NV', rent: [33, 66, 198, 594, 825, 990] },
  { name: 'Las Vegas Little White Wedding Chapel', type: 'property', color: '#008000', price: 210, position: 25, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Las%20Vegas%20Little%20White%20Wedding%20Chapel1.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Las%20Vegas%20Little%20White%20Wedding%20Chapel2.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Little%20White%20Wedding%20Chapel%201.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Little%20White%20Wedding%20Chapel%202.mp4'], address: '1301 Las Vegas Blvd S, Las Vegas, NV 89104', rent: [38, 77, 231, 693, 962, 1155] },
  { name: 'Community Cards', type: 'community-chest', position: 26, videos: [] },
  { name: 'Sphere', type: 'property', color: '#008000', price: 240, position: 27, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Sphere%201.mp4'], address: '255 Sands Ave, Las Vegas, NV 89169', rent: [44, 88, 264, 792, 1100, 1320] },
  { name: 'Water Works', type: 'utility', price: 120, position: 28, videos: [], image: 'Images/water works.png', address: 'Las Vegas, NV', rent: [20] },
  { name: 'Caesars Palace', type: 'property', color: '#0000FF', price: 180, position: 29, isCasino: true, casinoGame: 'poker', purchaseLabel: 'Buy Penthouse', videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Caesars%20Palace1.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Caesars%20Palace3.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Caesars%20Palace4.mp4'], address: '3570 S Las Vegas Blvd, Las Vegas, NV 89109', rent: [46, 92, 277, 831, 1155, 1386] },
  { name: 'GO TO JAIL', type: 'corner', position: 30, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Imgoingtojail.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Jailclip4.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Jailclip5.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/jailclip6.mp4_1743296163946.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Jailmoment2%28cropped%29.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/jailmoment3%28cropped%29.mp4'] },
  { name: 'Luxury Tax', type: 'tax', amount: 75, position: 31, videos: [], image: '' },
  { name: 'Chance', type: 'chance', position: 32, videos: [] },
  { name: 'House of Blues', type: 'property', color: '#0000FF', price: 180, position: 33, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/House%20Of%20Blues1.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/House%20Of%20Blues2.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/House%20Of%20Blues3.mp4'], address: '3950 S Las Vegas Blvd, Las Vegas, NV 89119', rent: [33, 66, 198, 594, 825, 990] },
  { name: 'Bet MGM', type: 'property', color: '#0000FF', price: 210, position: 34, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/MGM%20Model%201.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/MGM%20Model%202.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/MGM%20Model%203.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/MGM%20Model%204.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/MGM%20Model%205.mp4'], address: '3799 S Las Vegas Blvd, Las Vegas, NV 89109', rent: [38, 77, 231, 693, 962, 1155] },
  { name: 'Wynn Las Vegas', type: 'property', color: '#4B0082', price: 240, position: 35, isCasino: true, casinoGame: 'craps', purchaseLabel: 'Buy Penthouse', videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Wynn%20Las%20Vegas1.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Wynn%20Las%20Vegas2.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Wynn%20Las%20Vegas3.mp4'], address: '3131 S Las Vegas Blvd, Las Vegas, NV 89109', rent: [38, 77, 231, 693, 962, 1155] },
  { name: 'The Cosmopolitan', type: 'property', color: '#4B0082', price: 210, position: 36, isCasino: true, casinoGame: 'slots', purchaseLabel: 'Buy Penthouse', videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/The%20Cosmopolitan1.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/The%20Cosmopolitan2.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/The%20Cosmopolitan3.mp4'], address: '3708 S Las Vegas Blvd, Las Vegas, NV 89109', rent: [31, 61, 181, 544, 770, 935] },
  { name: 'The Mirage', type: 'property', color: '#FFA500', price: 400, position: 37, purchaseLabel: 'Buy Penthouse', videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/RecentVideos/TheMirage%201.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/RecentVideos/TheMirage%202.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/RecentVideos/TheMirage%203.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/Mirage%201.mp4'], address: '3400 S Las Vegas Blvd, Las Vegas, NV 89119', rent: [60, 120, 360, 1080, 1500, 1800] },
  { name: 'Horseback Riding', type: 'property', color: '#4B0082', price: 165, position: 38, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/RecentVideos/HorsebackRiding%202.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/RecentVideos/HorsebackRiding%201.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/horse6.mp4'], address: 'Red Rock Canyon National Conservation Area, Las Vegas, NV', rent: [29, 57, 171, 514, 715, 858] },
  { name: 'T-Mobile Arena', type: 'property', color: '#4B0082', price: 165, position: 39, videos: ['https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/RecentVideos/tmobilearena%201.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/RecentVideos/tmobilearena%202.mp4', 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Videos/JoaoTennisWin.mp4'], address: '3780 S Las Vegas Blvd, Las Vegas, NV 89158', rent: [31, 61, 181, 544, 770, 935] }
];

let tileImageCache = {};
let videoPreloadCache = {}; // Cache for preloaded video elements
let preloadedPositions = new Set(); // Track which positions have been preloaded

// Smart video preloading - preload videos for squares ahead of player
function preloadVideosAhead(currentPosition) {
  if (!currentPosition && currentPosition !== 0) return;

  // Preload next 6-12 positions that have videos
  const preloadRange = 12;
  const positionsToPreload = [];

  for (let i = 1; i <= preloadRange; i++) {
    const nextPos = (currentPosition + i) % 40;
    if (!preloadedPositions.has(nextPos)) {
      const tile = boardConfig.find(t => t.position === nextPos);
      if (tile && tile.videos && tile.videos.length > 0) {
        positionsToPreload.push(nextPos);
      }
    }
  }

  // Limit concurrent preloads to avoid network congestion
  const maxConcurrent = 2;
  positionsToPreload.slice(0, maxConcurrent).forEach(pos => {
    preloadVideoForPosition(pos);
  });
}

// Preload all videos for a position
function preloadVideoForPosition(position) {
  if (preloadedPositions.has(position)) return;

  const tile = boardConfig.find(t => t.position === position);
  if (!tile || !tile.videos || tile.videos.length === 0) return;

  // Initialize cache for this position as an array
  videoPreloadCache[position] = [];
  let loadedCount = 0;
  const totalVideos = tile.videos.length;

  tile.videos.forEach((videoUrl, index) => {
    // Create hidden video element for preloading
    const video = document.createElement('video');
    video.preload = 'auto';
    video.muted = true;
    video.style.display = 'none';
    // No crossOrigin: the R2 bucket sends no CORS headers, and these elements
    // only donate their .src anyway - pixels are never read from them.

    video.oncanplay = () => {
      console.log(`Preloaded video ${index + 1}/${totalVideos} for position ${position}: ${videoUrl}`);
      videoPreloadCache[position][index] = video;
      loadedCount++;

      // Mark position as preloaded when all videos are loaded
      if (loadedCount >= totalVideos) {
        preloadedPositions.add(position);
        console.log(`All ${totalVideos} videos preloaded for position ${position}`);
      }
    };

    video.onerror = () => {
      console.log(`Failed to preload video ${index + 1}/${totalVideos} for position ${position}: ${videoUrl}`);
      loadedCount++;

      // Still mark as preloaded even if some fail, so we don't retry indefinitely
      if (loadedCount >= totalVideos) {
        preloadedPositions.add(position);
      }
    };

    video.src = videoUrl;
    document.body.appendChild(video);

    // Remove video from DOM after a delay (browser keeps it cached)
    setTimeout(() => {
      if (video.parentNode) {
        video.parentNode.removeChild(video);
      }
    }, 30000);
  });
}

// Clear preloaded videos that are behind the player
function clearOldPreloads(currentPosition) {
  const clearRange = 6;
  for (let i = 1; i <= clearRange; i++) {
    const prevPos = (currentPosition - i + 40) % 40;
    if (preloadedPositions.has(prevPos)) {
      preloadedPositions.delete(prevPos);
      delete videoPreloadCache[prevPos];
      console.log(`Cleared preload for position ${prevPos}`);
    }
  }
}

// Preload tile images before board creation
function preloadTileImages() {
  boardConfig.forEach(space => {
    if (space.image) {
      const img = new Image();
      img.crossOrigin = 'anonymous'; // Enable CORS for WebGL
      img.src = space.image;

      // Add R2 fallback on error (only for local images)
      img.onerror = function() {
        let r2Fallback = null;
        if (space.image === 'Images/water works.png') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Images/water%20works.png';
        } else if (space.image === 'Images/yellow_light_bulb.jpg') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Images/yellow_light_bulb.jpg';
        } else if (space.image === 'Images/baccaratsmiling.jpg') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/baccaratsmiling.jpg';
        } else if (space.image === 'Images/blackjacksmiling.jpg') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/blackjacksmiling.jpg';
        } else if (space.image === 'Images/pokersmiling.jpg') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/pokersmiling.jpg';
        } else if (space.image === 'Images/crapssmiling.jpg') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/crapssmiling.jpg';
        } else if (space.image === 'Images/slotssmiling.jpg') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/slotssmiling.jpg';
        }

        if (r2Fallback) {
          console.log(`Local tile image failed, trying R2 fallback: ${r2Fallback}`);
          img.crossOrigin = 'anonymous';
          img.src = r2Fallback;
          img.onerror = null; // Clear error handler after fallback
        }
      };

      tileImageCache[space.image] = img;
    }
  });
}

function initThreeJS() {
  console.log('Initializing Three.js...');

  // Preload tile images
  preloadTileImages();

  // Scene (no background)
  threeScene = new THREE.Scene();

  // Camera - top-down view (zoomed out further on mobile)
  const fov = window.innerWidth <= 768 ? 75 : 60;
  threeCamera = new THREE.PerspectiveCamera(fov, window.innerWidth / window.innerHeight, 0.1, 1000);
  const cameraHeight = getTopDownCameraHeight();
  threeCamera.position.set(0, cameraHeight, 0);
  threeCamera.lookAt(0, 0, 0);

  // Renderer - optimized for performance
  threeRenderer = new THREE.WebGLRenderer({ antialias: false, alpha: true });
  threeRenderer.shadowMap.enabled = false;
  threeRenderer.setPixelRatio(Math.min(window.devicePixelRatio, 1));

  const container = document.getElementById('three-container');
  if (container) {
    container.appendChild(threeRenderer.domElement);
    sizeBoardRenderer();
    new ResizeObserver(sizeBoardRenderer).observe(container);
    console.log('Three.js renderer added to container');
  } else {
    console.error('Three.js container not found');
  }

  // Orbit controls - allow rotation
  orbitControls = new THREE.OrbitControls(threeCamera, threeRenderer.domElement);
  orbitControls.enableDamping = true;
  orbitControls.dampingFactor = 0.05;
  orbitControls.enablePan = false;
  orbitControls.enableRotate = true;
  orbitControls.minDistance = 8;
  orbitControls.maxDistance = 20;
  orbitControls.target.set(0, 0, 0);

  // Mobile detection only
  window.isMobileView = window.innerWidth <= 768;
  window.cameraFollowMode = false; // Disabled - keep board centered on mobile

  // Only disable orbit controls on mobile
  if (window.cameraFollowMode) {
    orbitControls.enabled = false;
  }

  // Mobile camera following mode
  window.isMobileView = window.innerWidth <= 768;
  window.cameraFollowMode = false; // Disabled - keep board centered on mobile

  // Disable orbit controls on mobile for camera follow mode
  if (window.cameraFollowMode) {
    orbitControls.enabled = false;
  }

  // Lighting
  const ambientLight = new THREE.AmbientLight(0xffffff, 0.4);
  threeScene.add(ambientLight);

  const directionalLight = new THREE.DirectionalLight(0xffffff, 0.8);
  directionalLight.position.set(5, 10, 5);
  directionalLight.castShadow = true;
  threeScene.add(directionalLight);

  const pointLight = new THREE.PointLight(0x4a9eff, 0.5, 20);
  pointLight.position.set(0, 5, 0);
  threeScene.add(pointLight);

  // Create board group
  board3DGroup = new THREE.Group();
  threeScene.add(board3DGroup);

  // Create carousel plane
  createCarouselPlane();

  // Physics World
  physicsWorld = new CANNON.World();
  physicsWorld.gravity.set(0, -9.82, 0);
  physicsWorld.broadphase = new CANNON.NaiveBroadphase();
  physicsWorld.solver.iterations = 10;

  // Ground plane (invisible physics ground)
  const groundBody = new CANNON.Body({
    mass: 0,
    shape: new CANNON.Plane(),
    material: new CANNON.Material({ friction: 0.3, restitution: 0.3 })
  });
  groundBody.quaternion.setFromAxisAngle(new CANNON.Vec3(1, 0, 0), -Math.PI / 2);
  physicsWorld.addBody(groundBody);

  // Load dice model
  loadDiceModel();

  // Initialize lobby helicopter
  initLobbyHelicopter();

  // Don't start animation loop until game starts
  // animateThreeJS();

  // Handle window resize
  window.addEventListener('resize', onWindowResize);

  console.log('Three.js initialized');
}

function create3DBoard() {
  if (!board3DGroup) {
    console.error('board3DGroup is not initialized');
    return;
  }

  const boardSize = 11;

  // Calculate board dimensions to match tile positions
  const boardSpan = 10 * step; // 10 tiles across
  const boardActualSize = boardSpan + tileSize * 0.5; // Add slight margin

  // Board base - sized to match tile positions
  const boardBase = new THREE.Mesh(
    new THREE.BoxGeometry(boardActualSize, 0.025, boardActualSize),
    new THREE.MeshPhongMaterial({
      color: 0x0f0f0f,
      emissive: 0x1a1a1a,
      emissiveIntensity: 0.35,
      shininess: 60,
      specular: 0x1a3a5c
    })
  );
  boardBase.position.y = -0.012;
  board3DGroup.add(boardBase);

  // Glowing rim - sized to match board
  const rim = new THREE.Mesh(
    new THREE.BoxGeometry(boardActualSize + 0.12, 0.012, boardActualSize + 0.12),
    new THREE.MeshBasicMaterial({
      color: 0x4a9eff,
      transparent: true,
      opacity: 0.35
    })
  );
  rim.position.y = 0.002;
  board3DGroup.add(rim);

  // Center pad - sized to match inner area
  const innerSpan = 9 * step - gap;
  const centerPad = new THREE.Mesh(
    new THREE.BoxGeometry(innerSpan * 0.98, 0.028, innerSpan * 0.98),
    new THREE.MeshPhongMaterial({
      color: 0x1a1f28,
      emissive: 0x243447,
      emissiveIntensity: 0.4,
      shininess: 70,
      specular: 0x4a9eff
    })
  );
  centerPad.position.y = tileHeight * 0.5;
  board3DGroup.add(centerPad);

  // Create tiles around perimeter
  for (let row = 0; row < boardSize; row++) {
    for (let col = 0; col < boardSize; col++) {
      let position = null;

      if (row === 0) position = col;
      else if (row === 10) position = 20 + (10 - col);
      else if (col === 0) position = 30 + (10 - row);
      else if (col === 10) position = 10 + row;
      else continue;

      const spaceData = boardConfig[position];
      if (!spaceData) continue;

      const x = (col - 5) * step;
      const z = (row - 5) * step;
      
      // Store cell position for tokens (create tile asynchronously)
      boardCells.push({
        index: position,
        x: x,
        z: z,
        tile: spaceData
      });
      
      // Create tile asynchronously to avoid blocking UI
      setTimeout(() => {
        const tile = createTile(spaceData, row, col);
        tile.position.set(x, tileHeight / 2, z);
        tile.rotation.y = getTileFacingRotationY(row, col);
        tile.userData.position = position;
        board3DGroup.add(tile);
      }, 0);
    }
  }
}

function createTile(spaceData, row, col) {
  const group = new THREE.Group();

  const slab = new THREE.Mesh(
    new THREE.BoxGeometry(tileSize * 0.98, tileHeight, tileSize * 0.98),
    new THREE.MeshPhongMaterial({
      color: 0x0c1018,
      emissive: 0x050810,
      emissiveIntensity: 0.6,
      shininess: 95,
      specular: 0x5588bb
    })
  );
  group.add(slab);

  const tex = createMonopolyFaceTexture(spaceData, row, col);

  const faceMat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    depthWrite: true
  });
  const face = new THREE.Mesh(
    new THREE.PlaneGeometry(tileSize * 0.9, tileSize * 0.9),
    faceMat
  );
  face.rotation.x = -Math.PI / 2;
  face.position.y = tileHeight / 2 + 0.004;
  group.add(face);

  const edgeGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(tileSize * 0.99, tileHeight + 0.004, tileSize * 0.99));
  const edgeLines = new THREE.LineSegments(
    edgeGeo,
    new THREE.LineBasicMaterial({ color: 0x5aa8ff, transparent: true, opacity: 0.28 })
  );
  group.add(edgeLines);

  // Load 3D model if specified (for County Fair)
  if (spaceData.model) {
    const loader = new THREE.GLTFLoader();
    loader.load(
      spaceData.model,
      (object) => {
        const model = object.scene;
        model.scale.set(0.02, 0.02, 0.02); // Make it very small
        model.position.y = tileHeight / 2 + 0.2;
        model.rotation.y = 0; // No rotation
        group.add(model);

        if (spaceData.position === COUNTY_FAIR_POSITION) {
          model.updateWorldMatrix(true, true);
          const wheelBounds = new THREE.Box3().setFromObject(model);
          if (Number.isFinite(wheelBounds.max.y)) {
            countyFairWheelTopWorldY = Math.min(Math.max(wheelBounds.max.y, 0.7), 2.4);
          }
        }

        // Add animation for spinning
        if (object.animations && object.animations.length > 0) {
          const mixer = new THREE.AnimationMixer(model);
          const action = mixer.clipAction(object.animations[0]);
          action.play();
          action.setLoop(THREE.LoopRepeat);

          // Animate the mixer
          const clock = new THREE.Clock();
          function animateFerrisWheel() {
            requestAnimationFrame(animateFerrisWheel);
            mixer.update(clock.getDelta());
          }
          animateFerrisWheel();
        }
      },
      undefined,
      (error) => {
        console.error('Error loading 3D model:', error);
      }
    );
  }

  // Load image for utilities/tax if specified
  if (spaceData.image && (spaceData.type === 'utility' || spaceData.type === 'tax')) {
    const textureLoader = new THREE.TextureLoader();
    textureLoader.load(
      spaceData.image,
      (texture) => {
        const imageMat = new THREE.MeshBasicMaterial({
          map: texture,
          transparent: true,
          depthWrite: true
        });
        const imageFace = new THREE.Mesh(
          new THREE.PlaneGeometry(tileSize * 0.85, tileSize * 0.85),
          imageMat
        );
        imageFace.rotation.x = -Math.PI / 2;
        imageFace.position.y = tileHeight / 2 + 0.005;
        group.add(imageFace);
      },
      undefined,
      (error) => {
        console.error('Error loading tile image:', error);
      }
    );
  }

  return group;
}

function getTileFacingRotationY(row, col) {
  if (row === 0) return 0;
  if (row === 10) return Math.PI;
  if (col === 0) return Math.PI / 2;
  if (col === 10) return -Math.PI / 2;
  return 0;
}

function createMonopolyFaceTexture(spaceData, row, col) {
  const W = 512;
  const H = 512;
  const pad = 10;
  const cornerR = 26;
  const stripThick = 64;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  ctx.translate(W, 0);
  ctx.scale(-1, 1);

  const inner = { x: pad + 4, y: pad + 4, w: W - (pad + 4) * 2, h: H - (pad + 4) * 2 };

  roundRectPath(ctx, pad, pad, W - pad * 2, H - pad * 2, cornerR);
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#161e2e');
  bg.addColorStop(0.45, '#0d1219');
  bg.addColorStop(1, '#1a2638');
  ctx.fillStyle = bg;
  ctx.fill();

  const c = stripAccentColor(spaceData);

  ctx.save();
  roundRectPath(ctx, pad, pad, W - pad * 2, H - pad * 2, cornerR);
  ctx.clip();

  const lg = ctx.createLinearGradient(0, inner.y, 0, inner.y + stripThick);
  lg.addColorStop(0, c);
  lg.addColorStop(1, hexToRgba(c, 0.55));
  ctx.fillStyle = lg;
  ctx.fillRect(inner.x, inner.y, inner.w, stripThick);
  ctx.restore();

  ctx.save();
  roundRectPath(ctx, pad + 1, pad + 1, W - (pad + 1) * 2, H - (pad + 1) * 2, cornerR - 1);
  ctx.strokeStyle = 'rgba(74, 158, 255, 0.55)';
  ctx.lineWidth = 2.5;
  ctx.shadowColor = 'rgba(74, 158, 255, 0.65)';
  ctx.shadowBlur = 12;
  ctx.stroke();
  ctx.restore();

  ctx.save();
  roundRectPath(ctx, pad, pad, W - pad * 2, H - pad * 2, cornerR);
  ctx.clip();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // Draw image if specified and preloaded (for utilities like Electric Company and Water Works)
  if (spaceData.image && tileImageCache[spaceData.image] && tileImageCache[spaceData.image].complete) {
    ctx.save();
    roundRectPath(ctx, pad, pad, W - pad * 2, H - pad * 2, cornerR);
    ctx.clip();
    const imgSize = Math.min(inner.w, inner.h - stripThick - 20);
    const imgX = (W - imgSize) / 2;
    const imgY = inner.y + stripThick + 10;
    ctx.drawImage(tileImageCache[spaceData.image], imgX, imgY, imgSize, imgSize);
    ctx.restore();
  }

  if (spaceData.type === 'chance') {
    ctx.fillStyle = '#f8fbff';
    ctx.font = '900 85px "Arial Black", "Impact", sans-serif';
    ctx.fillText('CHANCE', W / 2, H / 2 - 100);
    ctx.font = '900 220px "Arial Black", "Impact", sans-serif';
    ctx.fillStyle = '#ffc107';
    ctx.shadowColor = 'rgba(255, 193, 7, 0.45)';
    ctx.shadowBlur = 18;
    ctx.fillText('?', W / 2, H / 2 + 80);
  } else if (spaceData.type === 'community-chest') {
    ctx.fillStyle = '#f8fbff';
    ctx.font = '900 72px "Arial Black", "Impact", sans-serif';
    ctx.fillText('COMMUNITY', W / 2, H / 2 - 60);
    ctx.fillText('CHEST', W / 2, H / 2 + 45);
  } else {
    // Hide text only for utilities (Electric Company, Water Works) - they have images
    if (spaceData.type !== 'utility') {
      ctx.shadowBlur = 0;
      ctx.fillStyle = '#f5f8fc';
      ctx.font = '900 58px "Arial Black", "Impact", sans-serif';
      const displayName = spaceData.isCasino ? '★ ' + spaceData.name : spaceData.name;
      const bodyLines = wrapCanvasLines(ctx, displayName, inner.w - 15, 3);
      const sub = tileSubLabel(spaceData);
      const lineH = 62;
      const extra = sub ? 1 : 0;
      let ty = H / 2 - ((bodyLines.length + extra - 1) * lineH) / 2 + 12;
      bodyLines.forEach((ln) => {
        ctx.fillText(ln, W / 2, ty);
        ty += lineH;
      });
      if (sub) {
        ctx.font = '900 50px "Arial Black", "Impact", sans-serif';
        ctx.fillStyle = 'rgba(190, 210, 235, 0.95)';
        ctx.fillText(sub, W / 2, ty + 10);
      }
    }
  }

  ctx.restore();

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  tex.flipY = false;
  tex.anisotropy = 8;
  return tex;
}

function stripAccentColor(spaceData) {
  if (spaceData.type === 'property' && spaceData.color) return spaceData.color;
  if (spaceData.type === 'railroad') return '#4a9eff';
  if (spaceData.type === 'utility') return '#95a5a6';
  if (spaceData.type === 'chance') return '#ffc107';
  if (spaceData.type === 'community-chest') return '#dc3545';
  if (spaceData.type === 'tax') return '#e74c3c';
  if (spaceData.type === 'corner') return '#4a9eff';
  return '#4a9eff';
}

function hexToRgba(hex, alpha) {
  const h = (hex || '#000000').replace('#', '');
  if (h.length !== 6) return `rgba(74, 158, 255, ${alpha})`;
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

function roundRectPath(ctx, x, y, w, h, radius) {
  const r = Math.min(radius, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function wrapCanvasLines(ctx, text, maxWidth, maxLines) {
  const words = text.split(' ');
  const lines = [];
  let currentLine = words[0];

  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    const width = ctx.measureText(currentLine + ' ' + word).width;
    if (width < maxWidth) {
      currentLine += ' ' + word;
    } else {
      lines.push(currentLine);
      currentLine = word;
      if (lines.length >= maxLines) break;
    }
  }
  lines.push(currentLine);
  return lines.slice(0, maxLines);
}

function tileSubLabel(spaceData) {
  if (spaceData.type === 'property') return spaceData.price ? `$${spaceData.price}` : '';
  if (spaceData.type === 'tax') return spaceData.amount ? `$${spaceData.amount}` : '';
  if (spaceData.type === 'railroad') return '$150';
  if (spaceData.type === 'utility') return '$100';
  return '';
}

function loadDiceModel() {
  console.log('Creating procedural dice with canvas textures (same as dice-viewer.html) but with physics');
  
  // Create procedural dice with physics
  createProceduralDiceWithPhysics();
  diceLoaded = true;
  console.log('Procedural dice with physics created successfully');
}

function createDiceTexture(value) {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  // White background with subtle gradient for depth
  const gradient = ctx.createLinearGradient(0, 0, size, size);
  gradient.addColorStop(0, '#ffffff');
  gradient.addColorStop(1, '#f0f0f0');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);

  // Black border with rounded corners effect
  ctx.strokeStyle = '#1a1a1a';
  ctx.lineWidth = 8;
  ctx.strokeRect(4, 4, size - 8, size - 8);

  // Inner border for depth
  ctx.strokeStyle = '#cccccc';
  ctx.lineWidth = 3;
  ctx.strokeRect(12, 12, size - 24, size - 24);

  // Draw pips for the value with shading
  const pipRadius = size / 14;
  const pipPositions = {
    1: [[0.5, 0.5]],
    2: [[0.25, 0.25], [0.75, 0.75]],
    3: [[0.25, 0.25], [0.5, 0.5], [0.75, 0.75]],
    4: [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]],
    5: [[0.25, 0.25], [0.75, 0.25], [0.5, 0.5], [0.25, 0.75], [0.75, 0.75]],
    6: [[0.25, 0.25], [0.75, 0.25], [0.25, 0.5], [0.75, 0.5], [0.25, 0.75], [0.75, 0.75]]
  };

  const positions = pipPositions[value] || pipPositions[1];
  positions.forEach(([x, y]) => {
    const px = x * size;
    const py = y * size;
    
    // Shadow for depth
    ctx.beginPath();
    ctx.arc(px + 3, py + 3, pipRadius, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.3)';
    ctx.fill();
    
    // Main pip with gradient
    const pipGradient = ctx.createRadialGradient(px - pipRadius * 0.3, py - pipRadius * 0.3, 0, px, py, pipRadius);
    pipGradient.addColorStop(0, '#444444');
    pipGradient.addColorStop(1, '#000000');
    ctx.beginPath();
    ctx.arc(px, py, pipRadius, 0, Math.PI * 2);
    ctx.fillStyle = pipGradient;
    ctx.fill();
    
    // Highlight
    ctx.beginPath();
    ctx.arc(px - pipRadius * 0.3, py - pipRadius * 0.3, pipRadius * 0.25, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.4)';
    ctx.fill();
  });

  const texture = new THREE.CanvasTexture(canvas);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.anisotropy = 4;
  return texture;
}

function createProceduralDiceWithPhysics() {
  const size = 0.3; // Smaller dice size
  const sep = 0.8; // Increased separation distance for better spread
  
  // Create dice 1
  const geometry1 = new THREE.BoxGeometry(size, size, size, 4, 4, 4);
  const materials1 = [
    new THREE.MeshStandardMaterial({ map: createDiceTexture(2), roughness: 0.2, metalness: 0.15 }),
    new THREE.MeshStandardMaterial({ map: createDiceTexture(5), roughness: 0.2, metalness: 0.15 }),
    new THREE.MeshStandardMaterial({ map: createDiceTexture(1), roughness: 0.2, metalness: 0.15 }),
    new THREE.MeshStandardMaterial({ map: createDiceTexture(6), roughness: 0.2, metalness: 0.15 }),
    new THREE.MeshStandardMaterial({ map: createDiceTexture(4), roughness: 0.2, metalness: 0.15 }),
    new THREE.MeshStandardMaterial({ map: createDiceTexture(3), roughness: 0.2, metalness: 0.15 })
  ];
  
  diceModel1 = new THREE.Mesh(geometry1, materials1);
  diceModel1.castShadow = true;
  diceModel1.receiveShadow = true;
  diceModel1.position.set(-sep, 0.25, 0);
  diceModel1.visible = false;
  board3DGroup.add(diceModel1);
  
  // Create dice 2
  const geometry2 = new THREE.BoxGeometry(size, size, size, 4, 4, 4);
  const materials2 = [
    new THREE.MeshStandardMaterial({ map: createDiceTexture(2), roughness: 0.2, metalness: 0.15 }),
    new THREE.MeshStandardMaterial({ map: createDiceTexture(5), roughness: 0.2, metalness: 0.15 }),
    new THREE.MeshStandardMaterial({ map: createDiceTexture(1), roughness: 0.2, metalness: 0.15 }),
    new THREE.MeshStandardMaterial({ map: createDiceTexture(6), roughness: 0.2, metalness: 0.15 }),
    new THREE.MeshStandardMaterial({ map: createDiceTexture(4), roughness: 0.2, metalness: 0.15 }),
    new THREE.MeshStandardMaterial({ map: createDiceTexture(3), roughness: 0.2, metalness: 0.15 })
  ];
  
  diceModel2 = new THREE.Mesh(geometry2, materials2);
  diceModel2.castShadow = true;
  diceModel2.receiveShadow = true;
  diceModel2.position.set(sep, 0.25, 0);
  diceModel2.visible = false;
  board3DGroup.add(diceModel2);
  
  // Create physics bodies for both dice
  const diceShape = new CANNON.Box(new CANNON.Vec3(0.15, 0.15, 0.15)); // Half of 0.3 scale
  
  diceBody1 = new CANNON.Body({
    mass: 2, // Heavy dice for realistic physics
    shape: diceShape,
    material: new CANNON.Material({ friction: 0.4, restitution: 0.1 }),
    linearDamping: 0.8, // High damping for fast settling
    angularDamping: 0.8
  });
  diceBody1.position.set(-sep, 5, 0);
  physicsWorld.addBody(diceBody1);

  diceBody2 = new CANNON.Body({
    mass: 2, // Heavy dice for realistic physics
    shape: diceShape,
    material: new CANNON.Material({ friction: 0.4, restitution: 0.1 }),
    linearDamping: 0.8, // High damping for fast settling
    angularDamping: 0.8
  });
  diceBody2.position.set(sep, 5, 0);
  physicsWorld.addBody(diceBody2);

  // Removed invisible walls to allow dice to spread out more naturally
}

function animateThreeJS() {
  requestAnimationFrame(animateThreeJS);

  // Update orbit controls
  if (orbitControls) {
    orbitControls.update();
  }

  // Mobile camera follow - ONLY on mobile, and NOT during dice rolling
  if (window.cameraFollowMode && gameState.gameStarted && !isRolling) {
    const currentPlayerIndex = gameState.currentPlayerIndex;
    const tokenData = playerTokenModels.find(t => t.playerIndex === currentPlayerIndex);

    if (tokenData && tokenData.model) {
      const tokenPos = tokenData.model.position;
      // Position camera in front of token so board is visible in background
      const targetX = tokenPos.x;
      const targetZ = tokenPos.z - 4;
      const targetY = 10;

      threeCamera.position.x += (targetX - threeCamera.position.x) * 0.05;
      threeCamera.position.z += (targetZ - threeCamera.position.z) * 0.05;
      threeCamera.position.y += (targetY - threeCamera.position.y) * 0.05;
      threeCamera.lookAt(tokenPos.x, 0, tokenPos.z);
    }
  }

  // Mobile camera follow mode - follow current player token (DUPLICATE - remove this)
  // REMOVED - duplicate of the code above

  // Update physics
  if (physicsWorld) {
    physicsWorld.step(1 / 60);
  }

  // Sync dice models with physics bodies
  if (diceModel1 && diceBody1 && diceLoaded) {
    diceModel1.position.copy(diceBody1.position);
    diceModel1.quaternion.copy(diceBody1.quaternion);
  }
  if (diceModel2 && diceBody2 && diceLoaded) {
    diceModel2.position.copy(diceBody2.position);
    diceModel2.quaternion.copy(diceBody2.quaternion);
  }

  // Update animation mixers (update all, not just walk)
  Object.values(playerAnimations).forEach((animData, index) => {
    if (animData.mixer) {
      animData.mixer.update(0.016); // Update at ~60fps for smoother animations
    }

    // Handle helicopter animations
    const tokenData = playerTokenModels.find(t => t.playerIndex === index);
    if (tokenData) {
      const player = gameState.players[index];

      if (player && player.token === 'Helicopter') {
        // Hover animation (only when not moving)
        if (animData.isHovering && !animData.isMoving) {
          const elapsed = (Date.now() - animData.hoverStartTime) / 1000;
          const hoverOffset = Math.sin(elapsed * 2) * 0.03; // Reduced bobbing (less up/down)
          tokenData.model.position.y = animData.hoverBaseY + hoverOffset;
        } else if (animData.isMoving) {
          // Keep at base height when moving
          tokenData.model.position.y = animData.hoverBaseY;
        }

        // Movement animation (forward tilt when moving)
        if (animData.isMoving) {
          const moveElapsed = (Date.now() - animData.moveStartTime) / 1000;
          // Gentle forward tilt during movement
          const tiltAngle = Math.sin(moveElapsed * 5) * 0.05; // Subtle tilting
          tokenData.model.rotation.x = tiltAngle;
        } else {
          // Reset tilt when not moving
          tokenData.model.rotation.x = 0;
        }
      }

      // Handle hopping animations (Cheeseburger, CoffeeCup, Shoe, TopHat)
      if (player && (player.token === 'Cheeseburger' || player.token === 'CoffeeCup' || player.token === 'Shoe' || player.token === 'TopHat')) {
        if (animData.isHopping && !animData.isMoving) {
          const elapsed = (Date.now() - animData.hopStartTime) / 1000;
          const hopOffset = Math.abs(Math.sin(elapsed * 4)) * 0.05; // Hopping motion
          tokenData.model.position.y = animData.hopBaseY + hopOffset;
        } else if (animData.isMoving) {
          // Keep at base height when moving
          tokenData.model.position.y = animData.hopBaseY;
        }
      }

      // Handle football throw animation
      if (player && player.token === 'Football') {
        if (animData.isThrowing) {
          const elapsed = (Date.now() - animData.throwStartTime) / 1000;
          // Spiral spinning animation when moving
          tokenData.model.rotation.x = elapsed * 15; // Fast forward spin
          tokenData.model.rotation.z = elapsed * 8; // Side spin for spiral effect
          tokenData.model.rotation.y = elapsed * 20; // Add rotation around Y axis for spiral
        } else {
          // Reset rotation when not moving
          tokenData.model.rotation.x = 0;
          tokenData.model.rotation.z = 0;
          tokenData.model.rotation.y = 0;
        }
      }
    }
  });

  // Render
  if (threeRenderer && threeScene && threeCamera) {
    threeRenderer.render(threeScene, threeCamera);
  }

  // Spectator viewport: follow whoever's turn it is
  const specPanel = document.getElementById('spectatorPanel');
  if (spectatorRenderer && spectatorCamera && specPanel && specPanel.style.display !== 'none'
      && gameState.gameStarted && hasSpectatablePlayers()) {
    const specIdx = getSpectatedPlayerIndex();
    const specToken = playerTokenModels.find(t => t.playerIndex === specIdx);
    if (specToken && specToken.model) {
      const p = specToken.model.position;
      // Camera sits beyond the token (away from board center) looking back in
      const len = Math.hypot(p.x, p.z) || 1;
      const bx = p.x / len;
      const bz = p.z / len;
      spectatorCamera.position.set(p.x + bx * 3.0, 5.4, p.z + bz * 3.0);
      spectatorCamera.lookAt(p.x, 0, p.z);
    } else {
      spectatorCamera.position.set(0, 14, 0);
      spectatorCamera.lookAt(0, 0, 0);
    }
    spectatorRenderer.render(threeScene, spectatorCamera);
  }
}

function onWindowResize() {
  if (lobbyHelicopterRenderer && lobbyHelicopterCamera) {
    lobbyHelicopterCamera.aspect = window.innerWidth / window.innerHeight;
    lobbyHelicopterCamera.updateProjectionMatrix();
    lobbyHelicopterRenderer.setSize(window.innerWidth, window.innerHeight);
  }
  sizeBoardRenderer();
  resizeSpectator();
}

// Size the board renderer + camera to the actual container (not the window),
// so the board isn't cropped/offset inside .board-container
function sizeBoardRenderer() {
  if (!threeCamera || !threeRenderer) return;
  const container = document.getElementById('three-container');
  const w = container ? container.clientWidth : 0;
  const h = container ? container.clientHeight : 0;
  if (!w || !h) return; // hidden (lobby) - keep last size
  threeCamera.aspect = w / h;
  const fov = window.innerWidth <= 768 ? 75 : 60;
  threeCamera.fov = fov;
  threeCamera.updateProjectionMatrix();
  threeRenderer.setSize(w, h);
  const cameraHeight = getTopDownCameraHeight();
  threeCamera.position.set(0, cameraHeight, 0);
  if (orbitControls) {
    orbitControls.update();
  }
}

// Visible viewport size of the board container (falls back to window when hidden)
function getBoardViewportSize() {
  const container = document.getElementById('three-container');
  if (container && container.clientWidth > 0 && container.clientHeight > 0) {
    return { w: container.clientWidth, h: container.clientHeight };
  }
  return { w: window.innerWidth, h: window.innerHeight };
}

// Top-down camera height - on mobile, zooms in so the board fills the screen width
function getTopDownCameraHeight() {
  if (window.innerWidth > 768) return 7.5;
  const vp = getBoardViewportSize();
  const aspect = vp.w / Math.max(1, vp.h);
  const boardWidth = 9.4; // board base + rim, with margin so it doesn't touch screen edges
  const halfFov = THREE.MathUtils.degToRad(75) / 2;
  const h = boardWidth / (2 * Math.tan(halfFov) * Math.max(aspect, 0.3));
  return Math.min(13, Math.max(6.5, h));
}

function setTopDownCamera() {
  if (!threeCamera) return;
  threeCamera.position.set(0, getTopDownCameraHeight(), 0);
  threeCamera.lookAt(0, 0, 0);
}

function roll3DDice() {
  if (!diceLoaded || isRolling || window.turnCompleting) {
    return;
  }

  // Reset turn-ended flag for new turn
  window.turnEnded = false;

  // Mark turn as completing
  window.turnCompleting = true;
  window.diceProcessed = false;

  // Increment roll ID to prevent stale callbacks from processing
  window.currentRollId = (window.currentRollId || 0) + 1;
  const thisRollId = window.currentRollId;

  // Capture the rolling player index to prevent stale player references
  const rollingPlayerIndex = gameState.currentPlayerIndex;
  const rollingPlayer = gameState.players[rollingPlayerIndex];
  markPlayerActivity(rollingPlayerIndex);

  // Ensure physics bodies exist
  if (!diceBody1 || !diceBody2 || !physicsWorld) {
    console.error('Physics bodies not ready for dice roll');
    return;
  }

  isRolling = true;
  diceModel1.visible = true;
  diceModel2.visible = true;

  // Play dice rolling sound
  if (typeof playDiceRollSound === 'function') {
    playDiceRollSound();
  }

  console.log('Starting dice roll for player:', gameState.players[gameState.currentPlayerIndex]?.name);

  // Always switch to a top-down view for the dice drop so the dice are visible,
  // no matter where the player left the camera
  window.savedCameraPosition = {
    x: threeCamera.position.x,
    y: threeCamera.position.y,
    z: threeCamera.position.z
  };
  orbitControls.enabled = false;
  setTopDownCamera();

  // Position dice above so they fall into camera view
  const diceDropHeight = window.innerWidth <= 768 ? 10 : 6;
  diceModel1.position.set(-0.1, diceDropHeight, 0);
  diceModel2.position.set(0.1, diceDropHeight, 0);

  // Wait for camera to switch, then start physics
  setTimeout(() => {
    startDicePhysics(rollingPlayerIndex, rollingPlayer, thisRollId);
  }, 200);
}

function startDicePhysics(rollingPlayerIndex, rollingPlayer, thisRollId) {
  // Reset dice positions above the board for the top-down camera view
  const diceDropHeight = window.innerWidth <= 768 ? 10 : 6;
  diceBody1.position.set(-0.1, diceDropHeight, 0);
  diceBody2.position.set(0.1, diceDropHeight, 0);

  // Reset dice rotations with random starting orientations
  diceBody1.quaternion.setFromAxisAngle(new CANNON.Vec3(Math.random(), Math.random(), Math.random()), Math.random() * Math.PI * 2);
  diceBody2.quaternion.setFromAxisAngle(new CANNON.Vec3(Math.random(), Math.random(), Math.random()), Math.random() * Math.PI * 2);

  // Reset velocities
  diceBody1.angularVelocity.set(0, 0, 0);
  diceBody1.velocity.set(0, 0, 0);
  diceBody2.angularVelocity.set(0, 0, 0);
  diceBody2.velocity.set(0, 0, 0);

  // Wake up the bodies
  diceBody1.wakeUp();
  diceBody2.wakeUp();

  // Apply strong random rotation and velocity for dramatic effect
  setTimeout(() => {
    diceBody1.angularVelocity.set(
      (Math.random() - 0.5) * 80, // Extremely fast rotation
      (Math.random() - 0.5) * 80,
      (Math.random() - 0.5) * 80
    );
    diceBody1.velocity.set(
      (Math.random() - 0.5) * 0.3,
      -15, // Very fast downward velocity for heavy dice
      (Math.random() - 0.5) * 0.3
    );

    diceBody2.angularVelocity.set(
      (Math.random() - 0.5) * 80, // Extremely fast rotation
      (Math.random() - 0.5) * 80,
      (Math.random() - 0.5) * 80
    );
    diceBody2.velocity.set(
      (Math.random() - 0.5) * 0.3,
      -15, // Very fast downward velocity for heavy dice
      (Math.random() - 0.5) * 0.3
    );
  }, 100);

  // Wait for dice to settle, then hide them after a delay
  const checkSettled = setInterval(() => {
    const speed1 = diceBody1.velocity.length();
    const speed2 = diceBody2.velocity.length();
    const angularSpeed1 = diceBody1.angularVelocity.length();
    const angularSpeed2 = diceBody2.angularVelocity.length();

    // Check if both dice have settled (stricter criteria to ensure completely flat)
    if (speed1 < 0.05 && speed2 < 0.05 && angularSpeed1 < 0.1 && angularSpeed2 < 0.1) {
      clearInterval(checkSettled);

      // Check if this is a stale callback from a previous roll
      if (window.currentRollId !== thisRollId) {
        console.log('Stale dice settled callback detected, ignoring');
        return;
      }

      // Check if dice were already processed by fallback
      if (window.diceProcessed) {
        console.log('Dice already processed by fallback, skipping normal processing');
        return;
      }

      console.log('Dice settled, processing results');

      // Mark dice as processed to prevent fallback from re-processing
      window.diceProcessed = true;

      // Wait 2.5 seconds after settling to show dice result, then hide dice and start token movement
      setTimeout(() => {
        diceModel1.visible = false;
        diceModel2.visible = false;

        // Mobile: restore camera AFTER token movement completes
        // Camera will be restored in movePlayerToken completion handler
        // Don't restore here anymore

        // Get dice results based on final rotation
        const currentPlayer = rollingPlayer;
        if (!currentPlayer) {
          console.error('Current player is undefined!');
          orbitControls.enabled = true;
          setTopDownCamera();
          return;
        }

        let diceResult1 = getDiceResult(diceBody1);
        let diceResult2 = getDiceResult(diceBody2);
        let totalDice = diceResult1 + diceResult2;

        console.log('Dice results:', diceResult1, diceResult2, 'Total:', totalDice);
        addAIMove(currentPlayer.name, `Rolled ${diceResult1} + ${diceResult2} = ${totalDice}`);

        // In multiplayer mode, broadcast dice roll to all players
        if (gameState.gameMode === 'multiplayer') {
          sendToAll({
            type: 'PLAYER_ACTION',
            action: 'DICE_ROLL',
            dice1: diceResult1,
            dice2: diceResult2,
            total: totalDice,
            playerIndex: rollingPlayerIndex
          });
        }

        // Calculate target position
        let newPosition = (currentPlayer.position + totalDice) % 40;
        console.log(`Moving ${currentPlayer.name} from position ${currentPlayer.position} to ${newPosition} (roll: ${totalDice})`);

        // Check for Go To Jail (position 30)
        if (newPosition === 30) {
          console.log(`${currentPlayer.name} landed on Go To Jail, sending to position 10`);
          const jailFromPosition = currentPlayer.position;
          switchAnimation(rollingPlayerIndex, 'walk');
          animatePlayerMovement(rollingPlayerIndex, jailFromPosition, 10, () => {
            currentPlayer.position = 10;
            currentPlayer.isInJail = true;
            currentPlayer.jailTurns = 0;
            switchAnimation(rollingPlayerIndex, 'idle');

            // In multiplayer mode, broadcast jail status and position to all players
            broadcastPlayerMove(rollingPlayerIndex, jailFromPosition, 10);
            if (gameState.gameMode === 'multiplayer') {
              sendToAll({
                type: 'PLAYER_ACTION',
                action: 'JAIL_STATUS',
                isInJail: true,
                jailTurns: 0,
                position: 10,
                playerIndex: rollingPlayerIndex
              });
            }

            showJailUI('Go directly to Jail!', () => {
              endTurn();
            });
          }, false);
        } else {
          // Normal movement
          const moveFromPosition = currentPlayer.position;
          switchAnimation(rollingPlayerIndex, 'walk');
          animatePlayerMovement(rollingPlayerIndex, moveFromPosition, newPosition, () => {
            currentPlayer.position = newPosition;
            console.log(`${currentPlayer.name} completed movement to position ${newPosition}`);
            switchAnimation(rollingPlayerIndex, 'idle');

            // In multiplayer mode, broadcast movement to all players
            broadcastPlayerMove(rollingPlayerIndex, moveFromPosition, newPosition);

            handleLanding(currentPlayer, newPosition, false);
          }, false);
        }
      }, 500);
    }
  }, 50);

  // Fallback: hide after 10 seconds max to prevent hanging
  setTimeout(() => {
    // Check if this is a stale callback from a previous roll
    if (window.currentRollId !== thisRollId) {
      console.log('Stale fallback timeout detected, ignoring');
      return;
    }
    
    clearInterval(checkSettled);
    if (isRolling && !window.diceProcessed) {
      console.log('Fallback timeout reached, forcing dice to settle and processing results');
      window.diceProcessed = true;
      isRolling = false;
      diceModel1.visible = false;
      diceModel2.visible = false;

      // Process dice results even if they didn't settle properly
      const currentPlayer = rollingPlayer;
      if (!currentPlayer) {
        console.error('Current player is undefined in fallback!');
        orbitControls.enabled = true;
        setTopDownCamera();
        return;
      }

      // Get dice results based on final rotation
      const diceResult1 = getDiceResult(diceBody1);
      const diceResult2 = getDiceResult(diceBody2);
      let totalDice = diceResult1 + diceResult2;

      // console.log('Fallback dice results:', diceResult1, diceResult2, 'Total:', totalDice);
      addAIMove(currentPlayer.name, `Rolled ${diceResult1} + ${diceResult2} = ${totalDice}`);

      // Move current player token
      let newPosition = (currentPlayer.position + totalDice) % 40;
      console.log(`Fallback: Moving ${currentPlayer.name} from position ${currentPlayer.position} to ${newPosition} (roll: ${totalDice})`);

      // Check for Go To Jail (position 30)
      if (newPosition === 30) {
        console.log(`${currentPlayer.name} landed on Go To Jail, sending to position 10`);
        const jailFromPosition = currentPlayer.position;
        switchAnimation(rollingPlayerIndex, 'walk');
        animatePlayerMovement(rollingPlayerIndex, jailFromPosition, 10, () => {
          currentPlayer.position = 10;
          currentPlayer.isInJail = true;
          currentPlayer.jailTurns = 0;
          switchAnimation(rollingPlayerIndex, 'idle');
          broadcastPlayerMove(rollingPlayerIndex, jailFromPosition, 10);
          showJailUI('Go directly to Jail!', () => {
            endTurn();
          });
        }, false);
      } else {
        // Normal movement
        const moveFromPosition = currentPlayer.position;
        switchAnimation(rollingPlayerIndex, 'walk');
        animatePlayerMovement(rollingPlayerIndex, moveFromPosition, newPosition, () => {
          currentPlayer.position = newPosition;
          console.log(`${currentPlayer.name} completed movement to position ${newPosition}`);
          switchAnimation(rollingPlayerIndex, 'idle');
          broadcastPlayerMove(rollingPlayerIndex, moveFromPosition, newPosition);
          handleLanding(currentPlayer, newPosition, false);
        }, false);
      }

      // Roll button will be enabled by endTurn() when turn completes
    }
  }, 10000);
}

// Debug function to force AI to roll
window.forcePlayerRoll = function() {
  const aiIndex = gameState.players.findIndex(p => p.isAI);
  if (aiIndex === -1) {
    console.log('No fake player found');
    return;
  }
  console.log(`Forcing ${gameState.players[aiIndex].name} to roll`);
  gameState.currentPlayerIndex = aiIndex;
  window.turnCompleting = false;
  isRolling = false;
  console.log(`[DEBUG] Forcing ${gameState.players[aiIndex].name} to roll`);
  roll3DDice();
};

// Debug function to force specific dice roll (not doubles-specific anymore)
window.forceDiceRoll = function(dice1, dice2, playerIndex = null) {
  console.log(`[DEBUG] Forcing dice roll: ${dice1} and ${dice2}`);
  
  // If playerIndex is provided, use that, otherwise use current player
  const intendedPlayerIndex = playerIndex !== null ? playerIndex : gameState.currentPlayerIndex;
  const intendedPlayer = gameState.players[intendedPlayerIndex];
  
  console.log(`[DEBUG] Target player index: ${intendedPlayerIndex}, Target player: ${intendedPlayer?.name}`);
  
  // Stop any current roll and clear intervals
  isRolling = false;
  window.turnCompleting = false;
  window.diceProcessed = false;
  
  // Cancel any pending AI roll timeouts
  if (window.aiRollTimeout) {
    clearTimeout(window.aiRollTimeout);
    window.aiRollTimeout = null;
  }
  
  // Set the current player to the intended player
  gameState.currentPlayerIndex = intendedPlayerIndex;
  
  const totalDice = dice1 + dice2;
  
  console.log('Dice results:', dice1, dice2, 'Total:', totalDice);
  console.log(`[DEBUG] Moving player: ${intendedPlayer.name} (index: ${intendedPlayerIndex})`);
  
  // Calculate target position
  let newPosition = (intendedPlayer.position + totalDice) % 40;
  
  // Check for Go To Jail
  if (newPosition === 30) {
    console.log(`${intendedPlayer.name} landed on Go To Jail, sending to position 10`);
    switchAnimation(intendedPlayerIndex, 'walk');
    animatePlayerMovement(intendedPlayerIndex, intendedPlayer.position, 10, () => {
      intendedPlayer.position = 10;
      intendedPlayer.isInJail = true;
      intendedPlayer.jailTurns = 0;
      switchAnimation(intendedPlayerIndex, 'idle');
      showJailUI('Go directly to Jail!', () => {
        endTurn();
      });
    }, false);
  } else {
    // Normal movement
    switchAnimation(intendedPlayerIndex, 'walk');
    animatePlayerMovement(intendedPlayerIndex, intendedPlayer.position, newPosition, () => {
      intendedPlayer.position = newPosition;
      console.log(`${intendedPlayer.name} completed movement to position ${newPosition}`);
      switchAnimation(intendedPlayerIndex, 'idle');
      handleLanding(intendedPlayer, newPosition, false);
    }, false);
  }
};

function getDiceResult(diceBody) {
  // Face detection based on which local axis points up
  // Mapping from user's dice model:
  // - local +Y (top) = 1
  // - local -Y (bottom) = 6
  // - local +Z (front) = 4
  // - local -Z (back) = 3
  // - local +X (right) = 2
  // - local -X (left) = 5
  
  const up = new THREE.Vector3(0, 1, 0);
  const q = new THREE.Quaternion(diceBody.quaternion.x, diceBody.quaternion.y, diceBody.quaternion.z, diceBody.quaternion.w);
  const localUp = up.clone().applyQuaternion(q.clone().invert());
  
  const lx = localUp.x;
  const ly = localUp.y;
  const lz = localUp.z;
  
  // Determine which face is pointing up based on local up vector
  if (ly > 0.9) return 1; // Top face (local +Y)
  if (ly < -0.9) return 6; // Bottom face (local -Y)
  if (lz > 0.9) return 4; // Front face (local +Z)
  if (lz < -0.9) return 3; // Back face (local -Z)
  if (lx > 0.9) return 2; // Right face (local +X)
  if (lx < -0.9) return 5; // Left face (local -X)
  
  // Fallback - use closest match
  const absLx = Math.abs(lx);
  const absLy = Math.abs(ly);
  const absLz = Math.abs(lz);
  const maxVal = Math.max(absLx, absLy, absLz);
  
  if (maxVal === absLy) return ly > 0 ? 1 : 6;
  if (maxVal === absLz) return lz > 0 ? 4 : 3;
  return lx > 0 ? 2 : 5;
}

// Handle landing on a square
function handleLanding(player, position, canRollAgain = false) {
  // Doubles are now treated as normal rolls - always end turn
  canRollAgain = false;
  // Get the tile configuration
  const tile = boardConfig.find(t => t.position === position);

  if (!tile) {
    endTurn();
    return;
  }

  // Mirror the landing video in the spectator view
  spectatorPlayTileVideos(position, gameState.players.indexOf(player));

  // Position 10 is Jail - "Just Visiting", no jail penalty
  if (position === 10) {
    console.log(`${player.name} is just visiting Jail (position 10) - no penalty`);
    addAIMove(player.name, `landed on ${tile.name} (Just Visiting)`);
    endTurn();
    return;
  }

  console.log(`Landed on position ${position} (${tile.name}), type: ${tile.type}`);

  // Preload videos for upcoming positions (smart preloading)
  preloadVideosAhead(position);
  // Clear old preloads that are behind the player
  clearOldPreloads(position);
  
  // Handle property tiles and railroads
  if (tile.type === 'property' || tile.type === 'railroad') {
    const owner = gameState.players.find(p => p.properties && p.properties.includes(position));
    
    // console.log(`[CASINO DEBUG] Player ${player.name} landed on ${tile.name} (position ${position})`);
    // console.log(`[CASINO DEBUG] Tile isCasino: ${tile.isCasino}, casinoGame: ${tile.casinoGame}, disableCasino: ${tile.disableCasino}`);
    // console.log(`[CASINO DEBUG] Property owner: ${owner ? owner.name : 'none'}`);
    // console.log(`[CASINO DEBUG] Player isAI: ${player.isAI}, isHuman: ${player.isHuman}`);
    
    if (!owner) {
      if (!player.isAI) {
        // If it's a casino property and not disabled, launch game first, then show purchase UI
        if (tile.isCasino && tile.casinoGame && !tile.disableCasino) {
          // console.log(`[CASINO DEBUG] Launching casino game: ${tile.casinoGame} for ${tile.name}`);
          launchCasinoGame(tile.casinoGame, tile, canRollAgain);
        } else {
          // console.log(`[CASINO DEBUG] Skipping casino game (disabled or not casino), showing purchase UI`);
          showPropertyPurchaseUI(tile, player, position, canRollAgain);
        }
      } else {
        if (player.money >= tile.price) {
          player.money -= tile.price;
          player.properties.push(tile.position);
          console.log(`${player.name} bought ${tile.name} for $${tile.price}`);
          
          // If it's a casino property, AI plays the game
          if (tile.isCasino && tile.casinoGame && !tile.disableCasino) {
            launchAICasinoGame(tile.casinoGame, tile, player, (outcome) => {
              outcome = outcome || simulateAICasinoOutcome(player, tile.casinoGame);
              player.money = Math.round(Math.max(0, player.money + outcome.net) * 100) / 100;
              addAIMove(player.name, `bought ${tile.name} for $${tile.price}, ${describeAICasinoOutcome(outcome, tile.casinoGame)}`);
              updatePlayerMoney();
              updatePlayersList();
              updatePropertiesList();
              checkGameEnd();
              endTurn();
            });
            return; // Don't call endTurn here, it's called in the callback
          } else {
            addAIMove(player.name, `bought ${tile.name} for $${tile.price}`);
          }
          updatePlayerMoney();
          updatePlayersList();
          updatePropertiesList();
          checkGameEnd();
        } else {
          addAIMove(player.name, `passed on ${tile.name}`);
        }
        endTurn();
      }
    } else if (owner !== player) {
      let rent;
      if (tile.rent && tile.rent.length > 0) {
        rent = tile.rent[0];
      } else {
        rent = Math.floor(tile.price * 0.1);
      }

      if (!player.isAI) {
        // If it's a casino property and not disabled, launch game first, then pay rent
        if (tile.isCasino && tile.casinoGame && !tile.disableCasino) {
          launchCasinoGame(tile.casinoGame, tile, canRollAgain);
        } else {
          showRentPaymentUI(tile, owner, rent, canRollAgain);
        }
      } else {
        // AI pays rent
        if (tile.isCasino && tile.casinoGame && !tile.disableCasino) {
          launchAICasinoGame(tile.casinoGame, tile, player, (outcome) => {
            outcome = outcome || simulateAICasinoOutcome(player, tile.casinoGame);
            player.money = Math.round(Math.max(0, player.money + outcome.net - rent) * 100) / 100;
            owner.money += rent;
            console.log(`${player.name} played ${tile.casinoGame} then paid $${rent} rent to ${owner.name} for ${tile.name}`);
            addAIMove(player.name, `paid $${rent} rent to ${owner.name} for ${tile.name}, ${describeAICasinoOutcome(outcome, tile.casinoGame)}`);
            addAIMove(owner.name, `collected $${rent} rent from ${player.name} for ${tile.name}`);
            updatePlayerMoney();
            updatePlayersList();
            checkGameEnd();
            endTurn();
          });
          return;
        } else {
          player.money -= rent;
          owner.money += rent;
          console.log(`${player.name} paid $${rent} rent to ${owner.name} for ${tile.name}`);
          addAIMove(player.name, `paid $${rent} rent to ${owner.name} for ${tile.name}`);
          addAIMove(owner.name, `collected $${rent} rent from ${player.name} for ${tile.name}`);
          updatePlayerMoney();
          updatePlayersList();
          checkGameEnd();
          endTurn();
        }
      }
    } else {
      // Player owns the property - show UI
      if (tile.isCasino && tile.casinoGame && !tile.disableCasino) {
        if (!player.isAI) {
          launchCasinoGame(tile.casinoGame, tile, canRollAgain);
        } else {
          // AI plays casino game
          launchAICasinoGame(tile.casinoGame, tile, player, (outcome) => {
            outcome = outcome || simulateAICasinoOutcome(player, tile.casinoGame);
            player.money = Math.round(Math.max(0, player.money + outcome.net) * 100) / 100;
            addAIMove(player.name, `played ${tile.name}, ${describeAICasinoOutcome(outcome, tile.casinoGame)}`);
            updatePlayerMoney();
            checkGameEnd();
            endTurn();
          });
          return;
        }
      } else {
        if (!player.isAI) {
          showOwnedPropertyUI(tile, canRollAgain);
        } else {
          endTurn();
        }
      }
    }
  } else if (tile.type === 'utility') {
    const owner = gameState.players.find(p => p.properties && p.properties.includes(position));

    if (!owner) {
      if (!player.isAI) {
        showPropertyPurchaseUI(tile, player, position, canRollAgain);
      } else {
        if (player.money >= tile.price) {
          player.money -= tile.price;
          player.properties.push(tile.position);
          console.log(`${player.name} bought ${tile.name} for $${tile.price}`);
          addAIMove(player.name, `landed on ${tile.name}, bought for $${tile.price}`);
          updatePlayerMoney();
          updatePlayersList();
          updatePropertiesList();
          checkGameEnd();
        } else {
          addAIMove(player.name, `passed on ${tile.name}`);
        }
        endTurn();
      }
    } else if (owner !== player) {
      const rent = tile.rent && tile.rent.length > 0 ? tile.rent[0] : Math.floor(tile.price * 0.1);

      if (!player.isAI) {
        // Show rent payment UI for human player
        showRentPaymentUI(tile, owner, rent, canRollAgain);
      } else {
        player.money -= rent;
        owner.money += rent;
        console.log(`${player.name} paid $${rent} rent to ${owner.name} for ${tile.name}`);
        addAIMove(player.name, `paid $${rent} rent to ${owner.name} for ${tile.name}`);
        updatePlayerMoney();
        checkGameEnd();
        endTurn();
      }
    } else {
      if (player.isAI) {
        endTurn();
      } else {
        showOwnedPropertyUI(tile, canRollAgain);
      }
    }
  } else if (tile.type === 'tax') {
    // Auto-pay tax without popup
    let amount;
    if (tile.type === 'tax') {
      amount = tile.amount;
    } else if (tile.type === 'utility') {
      amount = tile.rent && tile.rent.length > 0 ? tile.rent[0] : Math.floor(tile.price * 0.1);
    }
    player.money -= amount;
    console.log(`${player.name} paid $${amount} ${tile.name}`);
    addAIMove(player.name, `paid $${amount} ${tile.name}`);
    updatePlayerMoney();
    checkGameEnd();
    endTurn();
  } else if (tile.type === 'chance' || tile.type === 'community-chest') {
    // Auto-execute card without popup
    const cardDeck = tile.type === 'chance' ? chanceCards : communityChestCards;
    const randomCard = cardDeck[Math.floor(Math.random() * cardDeck.length)];

    console.log(`${player.name} drew a ${tile.type} card: ${randomCard.message}`);

    // Execute card action directly
    const playerIndex = gameState.players.findIndex(p => p === player);
    executeCardAction(randomCard, player, playerIndex, canRollAgain);
  } else {
    // Other tile types (corners like GO, Free Parking, etc.)
    addAIMove(player.name, `landed on ${tile.name}`);
    endTurn();
  }
}

// Chance and Community Chest card decks
const chanceCards = [
  { message: "Move to Las Vegas Grand Prix", action: "advance_to", position: 3 },
  { message: "Move to Bellagio (Blackjack)", action: "advance_to", position: 15 },
  { message: "Move to The Cosmopolitan (Slots)", action: "advance_to", position: 36 },
  { message: "Move to Venetian (Baccarat)", action: "advance_to", position: 13 },
  { message: "Move to Santa Fe Hotel and Casino (Poker)", action: "advance_to", position: 18 },
  { message: "Move to Hard Rock Hotel (Roulette)", action: "advance_to", position: 21 },
  { message: "Move to Wynn Las Vegas (Craps)", action: "advance_to", position: 35 },
  { message: "Collect $50 casino dividend", action: "gain_money", amount: 50 },
  { message: "Get out of Jail Free - Keep this card", action: "get_out_of_jail" },
  { message: "Move back 3 spaces", action: "go_back", spaces: 3 },
  { message: "🚔 Go to Jail! Move directly to Jail.", action: "go_to_jail" },
  { message: "Pay $25 per property for repairs", action: "pay_repairs", amount: 25 },
  { message: "Pay $150 speeding fine", action: "pay_fine", amount: 150 },
  { message: "Pay $50 to each player (Casino Chairman)", action: "pay_players", amount: 50 },
  { message: "Collect $150 investment returns", action: "gain_money", amount: 150 },
  { message: "Collect $500 Blackjack winnings", action: "gain_money", amount: 500 }
];

const communityChestCards = [
  { message: "Collect $400 casino jackpot", action: "gain_money", amount: 400 },
  { message: "Pay $200 doctor's fee", action: "pay_fine", amount: 200 },
  { message: "Collect $300 casino investment returns", action: "gain_money", amount: 300 },
  { message: "Get out of Jail Free - Keep this card", action: "get_out_of_jail" },
  { message: "🚔 Go to Jail! Move directly to Jail.", action: "go_to_jail" },
  { message: "Collect $400 vacation fund", action: "gain_money", amount: 400 },
  { message: "Collect $480 tax refund", action: "gain_money", amount: 480 },
  { message: "Collect $50 from each player (birthday)", action: "collect_from_players", amount: 50 },
  { message: "Collect $400 life insurance payout", action: "gain_money", amount: 400 },
  { message: "Pay $300 hospital fees", action: "pay_fine", amount: 300 },
  { message: "Pay $200 school fees", action: "pay_fine", amount: 200 },
  { message: "Collect $200 poker winnings", action: "gain_money", amount: 200 },
  { message: "Pay $150 per property for repairs", action: "pay_repairs", amount: 150 },
  { message: "Collect $100 Bingo prize", action: "gain_money", amount: 100 },
  { message: "Collect $400 inheritance", action: "gain_money", amount: 400 }
];

// Execute card action (for AI players)
function executeCardAction(card, player, playerIndex, canRollAgain = false) {
  // Doubles are now treated as normal rolls - always end turn
  canRollAgain = false;
  const action = card.action;
  const amount = card.amount || 0;
  const position = card.position || 0;
  const spaces = card.spaces || 0;
  const type = card.type || '';
  const message = card.message || '';

  switch (action) {
    case 'advance_to':
      const oldPosition = player.position;
      let newPosition = position;

      // Calculate steps forward and backward to find shortest path
      const stepsForward = (newPosition - oldPosition + 40) % 40;
      const stepsBackward = (oldPosition - newPosition + 40) % 40;
      const useReverse = stepsBackward < stepsForward;

      // Animate movement in shortest direction
      switchAnimation(playerIndex, 'walk');
      animatePlayerMovement(playerIndex, oldPosition, newPosition, () => {
        player.position = newPosition;
        switchAnimation(playerIndex, 'idle');
        broadcastPlayerMove(playerIndex, oldPosition, newPosition);
        addAIMove(player.name, `${message} (position ${newPosition})`);
        handleLanding(player, newPosition, canRollAgain);
      }, useReverse); // Use reverse if it's shorter
      break;
      
    case 'advance_to_nearest':
      // Find nearest tile of specified type
      const oldPositionNearest = player.position;
      let nearestPosition = oldPositionNearest;
      
      if (type === 'railroad') {
        // Find nearest railroad (monorail)
        const railroadPositions = [5, 14];
        let nearestRailroad = railroadPositions[0];
        let minDistance = Math.abs(oldPositionNearest - railroadPositions[0]);
        
        for (let i = 1; i < railroadPositions.length; i++) {
          const distance = Math.abs(oldPositionNearest - railroadPositions[i]);
          if (distance < minDistance) {
            minDistance = distance;
            nearestRailroad = railroadPositions[i];
          }
        }
        nearestPosition = nearestRailroad;
        console.log(`${player.name} Card: Advancing to nearest railroad at position ${nearestPosition}`);
      }

      // Animate forward movement
      switchAnimation(playerIndex, 'walk');
      animatePlayerMovement(playerIndex, oldPositionNearest, nearestPosition, () => {
        player.position = nearestPosition;
        switchAnimation(playerIndex, 'idle');
        broadcastPlayerMove(playerIndex, oldPositionNearest, nearestPosition);
        addAIMove(player.name, `${message} (position ${nearestPosition})`);
        handleLanding(player, nearestPosition, canRollAgain);
      }, false);
      break;
      
    case 'gain_money':
      player.money = Math.round((player.money + amount) * 100) / 100;
      updatePlayerMoney();
      addAIMove(player.name, message);
      endTurn();
      break;

    case 'pay_fine':
      player.money -= amount;
      updatePlayerMoney();
      checkGameEnd();
      addAIMove(player.name, message);
      endTurn();
      break;

    case 'go_to_jail':
      // Animate movement to jail position
      const jailCardFrom = player.position;
      switchAnimation(playerIndex, 'walk');
      animatePlayerMovement(playerIndex, jailCardFrom, 10, () => {
        player.position = 10;
        player.isInJail = true;
        player.jailTurns = 0;
        switchAnimation(playerIndex, 'idle');
        broadcastPlayerMove(playerIndex, jailCardFrom, 10);
        addAIMove(player.name, message);
        showJailUI('Go directly to Jail!', () => {
          endTurn();
        });
      }, false); // false = forward direction
      break;

    case 'go_back':
      let backPosition = (player.position - spaces + 40) % 40;
      const goBackFrom = player.position;
      // Animate backwards movement
      switchAnimation(playerIndex, 'walk');
      animatePlayerMovement(playerIndex, goBackFrom, backPosition, () => {
        player.position = backPosition;
        switchAnimation(playerIndex, 'idle');
        broadcastPlayerMove(playerIndex, goBackFrom, backPosition);
        addAIMove(player.name, message);
        handleLanding(player, backPosition);
      }, true); // true = reverse direction
      break;
      
    case 'get_out_of_jail':
      player.getOutOfJailCards = (player.getOutOfJailCards || 0) + 1;
      addAIMove(player.name, message);
      endTurn();
      break;

    case 'pay_players':
      gameState.players.forEach(otherPlayer => {
        if (otherPlayer !== player) {
          otherPlayer.money += amount;
          player.money -= amount;
        }
      });
      updatePlayerMoney();
      updatePlayersList();
      checkGameEnd();
      addAIMove(player.name, message);
      endTurn();
      break;

    case 'collect_from_players':
      gameState.players.forEach(otherPlayer => {
        if (otherPlayer !== player) {
          otherPlayer.money -= amount;
          player.money = Math.round((player.money + amount) * 100) / 100;
        }
      });
      updatePlayerMoney();
      updatePlayersList();
      checkGameEnd();
      addAIMove(player.name, message);
      endTurn();
      break;

    case 'pay_repairs':
      // Calculate total based on number of properties owned (including utilities)
      const ownedCount = (player.properties && player.properties.length) || 0;
      // Count utilities separately
      const utilityCount = player.properties ? player.properties.filter(p => {
        const tile = boardConfig.find(t => t.position === p);
        return tile && tile.type === 'utility';
      }).length : 0;
      const totalProperties = ownedCount + utilityCount;
      const totalAmount = totalProperties * amount;

      if (totalProperties > 0) {
        player.money -= totalAmount;
        updatePlayerMoney();
        checkGameEnd();
        addAIMove(player.name, `paid $${totalAmount} for ${totalProperties} properties (${amount} each)`);
      } else {
        addAIMove(player.name, 'no properties, no charge');
      }
      endTurn();
      break;
      
    default:
      endTurn();
  }
}

// Show chance/community card UI
function showCardUI(tile, canRollAgain = false) {
  // Security check
  if (!isCurrentPlayerAllowedToInteract()) {
    return;
  }

  const cardDeck = tile.type === 'chance' ? chanceCards : communityChestCards;
  const randomCard = cardDeck[Math.floor(Math.random() * cardDeck.length)];

  document.getElementById('cardTitle').textContent = tile.type === 'chance' ? 'Chance' : 'Community Chest';
  document.getElementById('cardMessage').textContent = randomCard.message;
  document.getElementById('cardOverlay').style.display = 'flex';

  // Store the card action for when OK is clicked
  document.getElementById('cardOverlay').dataset.cardAction = randomCard.action;
  document.getElementById('cardOverlay').dataset.cardAmount = randomCard.amount || 0;
  document.getElementById('cardOverlay').dataset.cardPosition = randomCard.position || 0;
  document.getElementById('cardOverlay').dataset.cardSpaces = randomCard.spaces || 0;
  document.getElementById('cardOverlay').dataset.cardType = randomCard.type || '';
  document.getElementById('cardOverlay').dataset.canRollAgain = canRollAgain;

  // Disable roll dice button while card UI is open
  if (rollDiceBtn) {
    rollDiceBtn.disabled = true;
  }
}

// Show jail UI with video
function showJailUI(message, callback) {
  const currentPlayer = gameState.players[gameState.currentPlayerIndex];
  
  // Don't show jail UI if another overlay is already open
  const propertyOverlay = document.getElementById('propertyOverlay');
  const jailPayOverlay = document.getElementById('jailPayOverlay');
  if (propertyOverlay && propertyOverlay.style.display === 'flex') {
    console.log('Skipping jail UI - property overlay is open');
    if (callback) callback();
    return;
  }
  if (jailPayOverlay && jailPayOverlay.style.display === 'flex') {
    console.log('Skipping jail UI - jail pay overlay is open');
    if (callback) callback();
    return;
  }

  document.getElementById('jailMessage').textContent = message;

  // Hide proceed button for AI players - make completely invisible and unclickable
  const jailProceedBtn = document.getElementById('jailProceedBtn');
  if (currentPlayer && currentPlayer.isAI) {
    jailProceedBtn.style.display = 'none';
    jailProceedBtn.disabled = true;
    jailProceedBtn.style.visibility = 'hidden';
    jailProceedBtn.style.pointerEvents = 'none';
  } else {
    jailProceedBtn.style.display = 'block';
    jailProceedBtn.disabled = false;
    jailProceedBtn.style.visibility = 'visible';
    jailProceedBtn.style.pointerEvents = 'auto';
  }

  // Load and play random jail video
  const jailVideo = document.getElementById('jailVideo');
  // Determine which jail tile to use based on current player position
  // JAIL is position 10, GO TO JAIL is position 30 - both share jail videos
  const jailPosition = currentPlayer.position === 30 ? 30 : 10;
  const jailTile = boardConfig.find(t => t.position === jailPosition);

  if (jailTile && jailTile.videos && jailTile.videos.length > 0) {
    // Track last played jail video to avoid repeats
    if (!window.lastPlayedVideos) {
      window.lastPlayedVideos = {};
    }

    // Use position-specific key to avoid conflict between JAIL (10) and GO TO JAIL (30)
    const jailKey = 'jail_' + jailTile.position;
    const lastPlayed = window.lastPlayedVideos[jailKey];
    let randomVideo;
    let attempts = 0;
    do {
      randomVideo = jailTile.videos[Math.floor(Math.random() * jailTile.videos.length)];
      attempts++;
    } while (lastPlayed === randomVideo && attempts < 10 && jailTile.videos.length > 1);

    window.lastPlayedVideos[jailKey] = randomVideo;
    jailVideo.src = randomVideo;
    jailVideo.muted = false; // Ensure audio is not muted
    jailVideo.volume = 1.0; // Set volume to max
    jailVideo.load();

    let videoEnded = false;
    let jailFallbackTimeout = null;

    // Add event handlers for better loading detection
    jailVideo.oncanplay = () => {
      console.log(`Jail video can play: ${randomVideo}`);
    };

    jailVideo.oncanplaythrough = () => {
      console.log(`Jail video can play through: ${randomVideo}`);
    };

    jailVideo.onplaying = () => {
      console.log(`Jail video started playing: ${randomVideo}`);
    };

    jailVideo.onwaiting = () => {
      console.log(`Jail video buffering: ${randomVideo}`);
    };

    jailVideo.onerror = (e) => {
      console.log(`Jail video error for ${randomVideo}:`, e);
      // Try next video if available
      const currentIndex = jailTile.videos.indexOf(randomVideo);
      if (jailTile.videos.length > 1) {
        const nextIndex = (currentIndex + 1) % jailTile.videos.length;
        const nextVideo = jailTile.videos[nextIndex];
        console.log(`Trying next jail video: ${nextVideo}`);
        window.lastPlayedVideos[jailKey] = nextVideo;
        jailVideo.src = nextVideo;
        jailVideo.load();
        jailVideo.play().catch(err => console.log('Video play error:', err));
      }
    };

    // For AI: auto-close when video ends
    // For human: show overlay with proceed button, video plays in background
    if (currentPlayer && currentPlayer.isAI) {
      // AI: show overlay, play video, auto-close when done
      document.getElementById('jailOverlay').style.display = 'flex';
      jailVideo.play().catch(e => console.log('Video play error:', e));

      jailVideo.onended = function() {
        if (videoEnded) return;
        videoEnded = true;
        console.log('Jail video ended naturally');
        jailVideo.pause();
        jailVideo.currentTime = 0;
        document.getElementById('jailOverlay').style.display = 'none';
        if (callback) callback();
      };

      jailFallbackTimeout = setTimeout(() => {
        if (!videoEnded) {
          console.log('Jail video fallback timeout (15s), closing overlay');
          videoEnded = true;
          jailVideo.pause();
          jailVideo.currentTime = 0;
          document.getElementById('jailOverlay').style.display = 'none';
          if (callback) callback();
        }
      }, 15000); // Increased to 15 seconds to match property video timeout

      // Store timeout for cleanup
      window.currentJailFallbackTimeout = jailFallbackTimeout;
    } else {
      // Human: show overlay with proceed button, play video
      document.getElementById('jailOverlay').style.display = 'flex';
      jailVideo.play().catch(e => console.log('Video play error:', e));

      // For human, video ending doesn't auto-close - they must click proceed
      jailVideo.onended = function() {
        jailVideo.pause();
        jailVideo.currentTime = 0;
      };
    }
  } else {
    // No video available
    if (currentPlayer && currentPlayer.isAI) {
      // AI: no video, just call callback immediately
      if (callback) callback();
    } else {
      // Human: show overlay with proceed button (no video)
      document.getElementById('jailOverlay').style.display = 'flex';
    }
  }

  // Disable roll dice button while in jail UI
  if (rollDiceBtn) {
    rollDiceBtn.disabled = true;
  }
}

// Show jail options UI (pay, roll for doubles, or skip turn)
function showJailOptionsUI() {
  // Security check
  if (!isCurrentPlayerAllowedToInteract()) {
    return;
  }

  const currentPlayer = gameState.players[gameState.currentPlayerIndex];
  if (!currentPlayer) return;

  // Clear jail fallback timeout if active
  if (window.currentJailFallbackTimeout) {
    clearTimeout(window.currentJailFallbackTimeout);
    window.currentJailFallbackTimeout = null;
  }

  // Stop jail video if playing
  const jailVideo = document.getElementById('jailVideo');
  if (jailVideo) {
    jailVideo.pause();
    jailVideo.currentTime = 0;
  }

  document.getElementById('jailPayOverlay').style.display = 'flex';
}

// Handle AI in jail - AI will use get out of jail card first, then pay if they have money
function handleAIInJail(aiPlayer) {
  setTimeout(() => {
    // Check if AI has get out of jail cards first
    if (aiPlayer.getOutOfJailCards && aiPlayer.getOutOfJailCards > 0) {
      // AI uses get out of jail card
      aiPlayer.getOutOfJailCards--;
      aiPlayer.isInJail = false;
      aiPlayer.jailTurns = 0;
      console.log(`${aiPlayer.name} used Get Out of Jail Free card (now has ${aiPlayer.getOutOfJailCards})`);
      
      // AI rolls dice
      setTimeout(() => {
        roll3DDice();
      }, 1000);
    } else if (aiPlayer.money >= 50) {
      // AI pays to get out
      aiPlayer.money -= 50;
      updatePlayerMoney();
      checkGameEnd();
      console.log(`${aiPlayer.name} paid $50 to get out of jail`);
      
      // AI rolls dice
      setTimeout(() => {
        roll3DDice();
      }, 1000);
    } else {
      // AI skips turn
      console.log(`${aiPlayer.name} cannot afford to pay, skipping turn`);
      setTimeout(() => {
        endTurn();
      }, 1000);
    }
  }, 2000);
}

// Show tax/utility UI
function showTaxUI(tile, player, canRollAgain = false) {
  // Security check
  if (!isCurrentPlayerAllowedToInteract()) {
    return;
  }

  document.getElementById('taxTitle').textContent = tile.name;

  let amount;
  if (tile.type === 'tax') {
    amount = tile.amount;
  } else if (tile.type === 'utility') {
    amount = tile.rent && tile.rent.length > 0 ? tile.rent[0] : Math.floor(tile.price * 0.1);
  }

  document.getElementById('taxMessage').textContent = `Pay $${amount}`;

  // Show image if available
  const taxImageContainer = document.getElementById('taxImageContainer');
  const taxImage = document.getElementById('taxImage');
  if (tile.image) {
    taxImage.src = tile.image; // Use full path directly
    taxImageContainer.classList.add('has-image');

    // Add R2 fallback on error (only for local images)
    taxImage.onerror = function() {
      let r2Fallback = null;
      if (tile.image === 'Images/water works.png') {
        r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Images/water%20works.png';
      } else if (tile.image === 'Images/yellow_light_bulb.jpg') {
        r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Images/yellow_light_bulb.jpg';
      } else if (tile.image === 'Images/baccaratsmiling.jpg') {
        r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/baccaratsmiling.jpg';
      } else if (tile.image === 'Images/blackjacksmiling.jpg') {
        r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/blackjacksmiling.jpg';
      } else if (tile.image === 'Images/pokersmiling.jpg') {
        r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/pokersmiling.jpg';
      } else if (tile.image === 'Images/crapssmiling.jpg') {
        r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/crapssmiling.jpg';
      } else if (tile.image === 'Images/slotssmiling.jpg') {
        r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/slotssmiling.jpg';
      }

      if (r2Fallback) {
        console.log(`Local image failed, trying R2 fallback: ${r2Fallback}`);
        taxImage.src = r2Fallback;
        taxImage.onerror = null; // Clear error handler after fallback
      }
    };
  } else {
    taxImageContainer.classList.remove('has-image');
  }

  document.getElementById('taxOverlay').style.display = 'flex';

  // Disable roll dice button while tax UI is open
  if (rollDiceBtn) {
    rollDiceBtn.disabled = true;
  }

  // Store for button handler
  window.currentTaxTile = tile;
  window.currentTaxPlayer = player;
  window.currentTaxCanRollAgain = canRollAgain;
}

// Tax OK button handler
document.getElementById('taxOkBtn').addEventListener('click', () => {
  const tile = window.currentTaxTile;
  const player = window.currentTaxPlayer;
  
  if (tile && player) {
    let amount;
    if (tile.type === 'tax') {
      amount = tile.amount;
    } else if (tile.type === 'utility') {
      amount = tile.rent && tile.rent.length > 0 ? tile.rent[0] : Math.floor(tile.price * 0.1);
    }
    player.money -= amount;
    syncMultiplayerMoney();
    console.log(`${player.name} paid $${amount}`);
    updatePlayerMoney();
    updatePlayersList();
    checkGameEnd();
  }
  
  document.getElementById('taxOverlay').style.display = 'none';
  
  // Only end turn if player can't roll again (no doubles)
  if (!window.currentTaxCanRollAgain) {
    endTurn();
  } else {
    // Re-enable roll button for player to roll again
    if (rollDiceBtn) {
      rollDiceBtn.disabled = false;
    }
  }
});

// Launch casino game
function launchCasinoGame(gameType, tile, canRollAgain = false) {
  // Don't launch minigames after the game is over (overlay would be hidden behind game-over screen)
  if (window.gameOverShown) return;
  // console.log(`[CASINO DEBUG] ===== LAUNCHING CASINO GAME =====`);
  // console.log(`[CASINO DEBUG] Game type: ${gameType}`);
  // console.log(`[CASINO DEBUG] Tile name: ${tile.name}`);
  // console.log(`[CASINO DEBUG] Tile position: ${tile.position}`);
  // console.log(`[CASINO DEBUG] Current player index: ${gameState.currentPlayerIndex}`);
  // console.log(`[CASINO DEBUG] Current player: ${gameState.players[gameState.currentPlayerIndex]?.name}`);
  // console.log(`[CASINO DEBUG] Game started: ${gameState.gameStarted}`);

  const currentPlayer = gameState.players[gameState.currentPlayerIndex];
  const owner = gameState.players.find(p => p.properties && p.properties.includes(tile.position));

  // Security check: ensure the player trying to play is actually the current player
  // In fake games, allow human players to play even if current player index points to AI
  if (currentPlayer.isAI && !gameState.isFakeGame) {
    console.error(`Security: ${currentPlayer.name} attempted to launch interactive casino game`);
    return;
  }
  // In fake games, also check if the current player is human regardless of isAI flag
  if (gameState.isFakeGame && !currentPlayer.isHuman) {
    console.error(`Security: ${currentPlayer.name} attempted to launch interactive casino game in fake game`);
    return;
  }

  // Security check: in multiplayer mode, ensure it's the local player's turn
  if (gameState.gameMode === 'multiplayer') {
    const localPlayerIndex = Number.isFinite(gameState.myPlayerIndex) ? gameState.myPlayerIndex : (gameState.isHost ? 0 : 1);
    if (gameState.currentPlayerIndex !== localPlayerIndex) {
      console.error('Security: Player attempted to launch casino game on opponent\'s turn');
      return;
    }
  }

  // console.log(`[CASINO DEBUG] Property owner: ${owner ? owner.name : 'none'}`);
  // console.log(`[CASINO DEBUG] Player balance: ${currentPlayer?.money}`);

  // No longer showing minigame in spectator panel - using fullscreen overlay for all players
  // The fullscreen overlay is handled directly by launchAutoPlayCasinoGame

  // Create casino game overlay
  const casinoOverlay = document.createElement('div');
  casinoOverlay.className = 'casino-overlay';
  casinoOverlay.id = 'casinoOverlay';
  casinoOverlay.style.cssText = `
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background: rgba(0, 0, 0, 0.9);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 3000;
  `;
  
  const gamePaths = {
    'baccarat': 'Baccarat/index.html',
    'blackjack': 'Blackjack/blackjack.html',
    'poker': 'PokerFP/poker.html',
    'roulette': 'Roulette/index.html',
    'craps': 'Craps/craps-game.html',
    'slots': 'slotMachine/slot-machine.html'
  };
  
  const gamePath = gamePaths[gameType] || gamePaths['blackjack'];
  const gameLabel = gameType.charAt(0).toUpperCase() + gameType.slice(1);
  // console.log(`[CASINO DEBUG] Game path: ${gamePath}`);
  
  casinoOverlay.innerHTML = `
    <div class="casino-container" style="width: 95%; height: 95%; max-width: 1400px; position: relative;">
      <button id="closeCasinoBtn" style="position: absolute; top: 10px; right: 10px; z-index: 10; padding: 10px 15px; background: #4a9eff; border: none; border-radius: 50%; color: white; cursor: pointer; font-size: 18px; font-weight: bold; width: 40px; height: 40px; display: flex; align-items: center; justify-content: center;">✕</button>
      <iframe id="casinoFrame" src="${gamePath}" style="width: 100%; height: 100%; border: none; border-radius: 0;"></iframe>
    </div>
  `;

  document.body.appendChild(casinoOverlay);

  // Set flag to prevent bankruptcy checks while casino is open
  window.casinoGameOpen = true;

  // Store canRollAgain state for when casino closes
  window.currentCasinoCanRollAgain = canRollAgain;
  
  // console.log(`[CASINO DEBUG] Casino overlay added to DOM`);
  
  // Wait for iframe to load, then initialize the game
  const iframe = document.getElementById('casinoFrame');
  iframe.onload = () => {
    // console.log(`[CASINO DEBUG] Iframe loaded successfully for ${gameType}`);
    
    // Add a small delay to ensure scripts are fully loaded
    setTimeout(() => {
      try {
        const iframeWindow = iframe.contentWindow;
        // Compact iframe layout so the whole minigame fits the container
        if (iframeWindow.document && iframeWindow.document.body) {
          iframeWindow.document.body.classList.add('iframe-mode');
        }
        // console.log(`[CASINO DEBUG] Got iframe window for ${gameType}`);
        // console.log(`[CASINO DEBUG] Available functions in iframe:`, Object.keys(iframeWindow).filter(key => key.includes('init')));
      
      // Balance sync callback - don't check game end here, wait until casino closes
      const balanceCallback = (newBalance) => {
        // console.log(`[CASINO DEBUG] Balance callback called: ${currentPlayer.money} -> ${newBalance}`);
        if (!Number.isFinite(newBalance)) {
          console.warn('[CASINO DEBUG] Ignoring non-finite balance from minigame:', newBalance);
          return;
        }
        // In fake games, always update the human player's balance, not the current player
        // because turns rotate and current player might be AI
        const playerToUpdate = gameState.isFakeGame ? gameState.players.find(p => p.isHuman) : currentPlayer;
        if (playerToUpdate) {
          const before = playerToUpdate.money;
          playerToUpdate.money = Math.max(0, Math.round(newBalance * 100) / 100); // Round to 2 decimal places
          // Persistent trace so balance bugs can be diagnosed after the fact:
          // dump with JSON.stringify(window.__casinoSyncLog) in the console
          (window.__casinoSyncLog = window.__casinoSyncLog || []).push({
            t: Date.now(), game: gameType, player: playerToUpdate.name,
            iframeBalance: newBalance, moneyBefore: before, moneyAfter: playerToUpdate.money
          });
          syncMultiplayerMoney();
          console.log(`[CASINO SYNC] iframe balance $${newBalance} -> ${playerToUpdate.name} money $${before} -> $${playerToUpdate.money}`);
          updatePlayerMoney();
          updatePlayersList();
        }
        // Don't check game end here - wait until casino closes (handled in closeCasinoBtn)
        // This prevents premature bankruptcy when player bets entire balance before game resolves
      };
      
      // Initialize the minigame with player's balance
      // In fake games, use the human player's balance instead of current player's balance
      const playerForBalance = gameState.isFakeGame ? gameState.players.find(p => p.isHuman) : currentPlayer;
      const initialBalance = playerForBalance ? playerForBalance.money : currentPlayer.money;
      window.__casinoStartBalance = initialBalance;
      addAIMove(playerForBalance ? playerForBalance.name : currentPlayer.name, `played ${gameLabel} — started with $${Math.round(initialBalance)}`);

      // console.log(`[CASINO DEBUG] Attempting to initialize ${gameType} minigame with balance: ${initialBalance}`);
      let initCalled = false;
      if (gameType === 'blackjack' && iframeWindow.initBlackjackMinigame) {
        // console.log(`[CASINO DEBUG] Found initBlackjackMinigame function`);
        iframeWindow.initBlackjackMinigame(document.getElementById('casinoFrame'), initialBalance, balanceCallback, playerForBalance.token);
        initCalled = true;
      } else if (gameType === 'poker' && iframeWindow.initPokerMinigame) {
        // console.log(`[CASINO DEBUG] Found initPokerMinigame function`);
        // console.log(`[CASINO DEBUG] Calling initPokerMinigame with balance: ${initialBalance}`);
        iframeWindow.initPokerMinigame(document.getElementById('casinoFrame'), initialBalance, balanceCallback);
        initCalled = true;
        // console.log(`[CASINO DEBUG] initPokerMinigame call completed`);
      } else if (gameType === 'roulette' && iframeWindow.initRouletteMinigame) {
        // console.log(`[CASINO DEBUG] Found initRouletteMinigame function`);
        iframeWindow.initRouletteMinigame(document.getElementById('casinoFrame'), initialBalance, balanceCallback);
        initCalled = true;
      } else if (gameType === 'craps' && iframeWindow.initCrapsMinigame) {
        iframeWindow.initCrapsMinigame(document.getElementById('casinoFrame'), initialBalance, balanceCallback);
        initCalled = true;
      } else if (gameType === 'slots' && iframeWindow.initSlotsMinigame) {
        iframeWindow.initSlotsMinigame(document.getElementById('casinoFrame'), initialBalance, balanceCallback);
        initCalled = true;
      } else if (gameType === 'baccarat' && iframeWindow.initBaccaratMinigame) {
        iframeWindow.initBaccaratMinigame(document.getElementById('casinoFrame'), initialBalance, balanceCallback, playerForBalance.token);
        initCalled = true;
      }

      if (!initCalled) {
        // console.log(`[CASINO DEBUG] No init function found for ${gameType}, using postMessage fallback`);
        iframeWindow.postMessage({
          type: 'SET_BALANCE',
          balance: initialBalance
        }, '*');
      }

    } catch (e) {
      console.error(`[CASINO DEBUG] Error initializing casino game:`, e);
    }
    }, 100); // Small delay to ensure scripts are loaded
  };

  // Close button handler
  document.getElementById('closeCasinoBtn').addEventListener('click', () => {
    // console.log(`[CASINO DEBUG] Close button clicked for ${gameType}`);

    // Sync balance from casino iframe before closing
    const iframeWindow = document.getElementById('casinoFrame').contentWindow;
    if (iframeWindow && Number.isFinite(iframeWindow.__casinoBalance)) {
      const casinoBalance = iframeWindow.__casinoBalance;
      // In fake games, always update the human player's balance
      const playerToUpdate = gameState.isFakeGame ? gameState.players.find(p => p.isHuman) : currentPlayer;
      if (playerToUpdate) {
        const before = playerToUpdate.money;
        playerToUpdate.money = Math.max(0, Math.round(casinoBalance * 100) / 100); // Round to 2 decimal places
        (window.__casinoSyncLog = window.__casinoSyncLog || []).push({
          t: Date.now(), game: gameType, player: playerToUpdate.name,
          iframeBalance: casinoBalance, moneyBefore: before, moneyAfter: playerToUpdate.money, via: 'close'
        });
        syncMultiplayerMoney();
        console.log(`[CASINO DEBUG] Synced balance from casino: $${casinoBalance} to ${playerToUpdate.name} ($${before} -> $${playerToUpdate.money})`);
        updatePlayerMoney();
      }
    } else {
      console.log(`[CASINO DEBUG] __casinoBalance not available, balance already synced via callback`);
    }

    const closingPlayer = gameState.isFakeGame ? gameState.players.find(p => p.isHuman) : currentPlayer;
    if (closingPlayer) {
      const startBal = Number.isFinite(window.__casinoStartBalance) ? window.__casinoStartBalance : null;
      const delta = startBal !== null ? Math.round((closingPlayer.money - startBal) * 100) / 100 : null;
      let outcomeText;
      const atTile = tile && tile.name ? ` (${tile.name})` : '';
      if (delta === null) {
        outcomeText = `finished ${gameLabel}${atTile} — balance $${Math.round(closingPlayer.money)}`;
      } else if (delta > 0) {
        outcomeText = `won $${delta} at ${gameLabel}${atTile}`;
      } else if (delta < 0) {
        outcomeText = `lost $${Math.abs(delta)} at ${gameLabel}${atTile}`;
      } else {
        outcomeText = `finished ${gameLabel}${atTile}`;
      }
      addAIMove(closingPlayer.name, outcomeText);
      // Remote clients only see money change via MONEY_SYNC - broadcast the
      // result text so they know what the win/loss came from.
      if (gameState.gameMode === 'multiplayer') {
        const pIdx = gameState.players.indexOf(closingPlayer);
        if (pIdx !== -1) {
          sendToAll({ type: 'PLAYER_ACTION', action: 'MOVE_LOG', playerIndex: pIdx, text: outcomeText });
        }
      }
      window.__casinoStartBalance = null;
    }

    document.body.removeChild(casinoOverlay);

    // Minigame closed - hand the spectator view back to the board cam
    hideSpectatorGame();
    sendToAll({ type: 'SPECTATE_MINIGAME', active: false });

    // Clear flag to allow bankruptcy checks again
    window.casinoGameOpen = false;

    // Check for game end after casino closes
    checkGameEnd();

    // After casino game, handle the rest of the flow
    if (!owner) {
      // Property is unowned - show purchase UI
      // console.log(`[CASINO DEBUG] Property unowned, showing purchase UI`);
      showPropertyPurchaseUI(tile, currentPlayer, tile.position, canRollAgain);
    } else if (owner !== currentPlayer) {
      // Property owned by another player - show rent payment UI
      // console.log(`[CASINO DEBUG] Property owned by ${owner.name}, showing rent UI`);
      let rent;
      if (tile.rent && tile.rent.length > 0) {
        rent = tile.rent[0];
      } else {
        rent = Math.floor(tile.price * 0.1);
      }
      showRentPaymentUI(tile, owner, rent, canRollAgain);
    } else {
      // Player owns the property - show owned property UI
      // console.log(`[CASINO DEBUG] Player owns property, showing owned UI`);
      showOwnedPropertyUI(tile, canRollAgain);
    }
  });
}

// ===== AI SPECTATOR VIEW =====
// Second WebGL viewport that follows an AI player's token, plus an overlay
// that shows the actual minigame iframe while the AI "plays" it.
const SPECTATOR_GAME_PATHS = {
  'baccarat': 'Baccarat/index.html',
  'blackjack': 'Blackjack/blackjack.html',
  'poker': 'PokerFP/poker.html',
  'roulette': 'Roulette/index.html',
  'craps': 'Craps/craps-game.html',
  'slots': 'slotMachine/slot-machine.html'
};

function hasSpectatablePlayers() {
  return (gameState.players || []).length > 1;
}

// The spectator cam watches whoever's turn it is right now
function getSpectatedPlayerIndex() {
  const players = gameState.players || [];
  if (!players.length) return -1;
  const idx = gameState.currentPlayerIndex;
  return (idx >= 0 && idx < players.length) ? idx : 0;
}

// True when the spectated seat is the local human - during your own turn
// there's nothing to spectate, so the panel stays hidden/blank
function isSelfPlayerIndex(idx) {
  const p = gameState.players[idx];
  if (!p) return false;
  if (gameState.gameMode === 'multiplayer') {
    return idx === (gameState.isHost ? 0 : (gameState.myPlayerIndex || 0));
  }
  return !!p.isHuman;
}

function setSpectatorStatus(text) {
  const el = document.getElementById('spectatorStatus');
  if (el) el.textContent = text;
}

function updateSpectatorStatus() {
  const idx = getSpectatedPlayerIndex();
  const p = idx >= 0 ? gameState.players[idx] : null;
  setSpectatorStatus(p ? `Spectating ${p.name}` : 'Spectating…');
}

// Hard-stop the spectator video - call whenever the view should go back to
// the board cam (turn changed, panel hidden, minigame opened, etc.)
function stopSpectatorVideo() {
  const v = document.getElementById('spectatorVideo');
  if (v) {
    v.pause();
    v.removeAttribute('src');
    v.load();
    v.style.display = 'none';
  }
  window.__spectatorVideoIdx = undefined;
}

// Play a landed tile's videos inside the spectator box (what the player
// would have watched on their screen), then hand the view back to the cam
function spectatorPlayTileVideos(position, playerIndex) {
  const panel = document.getElementById('spectatorPanel');
  if (panel && panel.style.display === 'none') return;
  
  // Only play videos if this is the spectated player
  const specIdx = getSpectatedPlayerIndex();
  if (playerIndex !== undefined && playerIndex !== specIdx) return;
  
  const tile = boardConfig.find(t => t.position === position);
  const videos = tile && tile.videos ? tile.videos.filter(Boolean) : [];
  if (!videos.length) return;
  const box = document.getElementById('spectatorBox');
  if (!box) return;

  // The player watches ONE randomly-picked video - mirror that, don't queue
  // the whole array
  const pick = videos[Math.floor(Math.random() * videos.length)];

  let v = document.getElementById('spectatorVideo');
  if (!v) {
    v = document.createElement('video');
    v.id = 'spectatorVideo';
    v.className = 'spectator-video';
    v.playsInline = true;
    v.volume = 0.6;
    v.muted = true;
    box.appendChild(v);
  }
  // Don't reset muted state - respect user's choice from previous video

  v.onended = stopSpectatorVideo;
  v.onerror = stopSpectatorVideo;
  v.src = pick;
  v.style.display = 'block';
  window.__spectatorVideoIdx = specIdx;
  v.play().catch(() => stopSpectatorVideo());

  // Update mute button to reflect current state
  const muteBtn = document.getElementById('spectatorMuteBtn');
  if (muteBtn) {
    muteBtn.textContent = v.muted ? '🔇' : '🔊';
  }
}

function updateSpectatorPanel() {
  const panel = document.getElementById('spectatorPanel');
  if (!panel) return;
  const selfTurn = isSelfPlayerIndex(getSpectatedPlayerIndex());
  const show = !!(gameState.gameStarted && hasSpectatablePlayers() && !selfTurn);
  panel.style.display = show ? 'flex' : 'none';
  if (show) {
    initSpectatorRenderer();
    updateSpectatorStatus();
    // Kill any video that belonged to the previous spectated player
    if (window.__spectatorVideoIdx !== undefined && window.__spectatorVideoIdx !== getSpectatedPlayerIndex()) {
      stopSpectatorVideo();
    }
  } else {
    stopSpectatorVideo();
    hideSpectatorGame();
  }
}

function initSpectatorRenderer() {
  if (spectatorRenderer) {
    resizeSpectator();
    return;
  }
  const box = document.getElementById('spectatorCanvas');
  if (!box || !threeScene) return;
  spectatorRenderer = new THREE.WebGLRenderer({ antialias: false, alpha: true });
  spectatorRenderer.setPixelRatio(1);
  spectatorCamera = new THREE.PerspectiveCamera(55, 1, 0.1, 300);
  box.appendChild(spectatorRenderer.domElement);
  resizeSpectator();
}

function resizeSpectator() {
  const box = document.getElementById('spectatorCanvas');
  if (!box || !spectatorRenderer || !spectatorCamera) return;
  const w = box.clientWidth || 200;
  const h = box.clientHeight || 120;
  spectatorRenderer.setSize(w, h, false);
  spectatorCamera.aspect = w / h;
  spectatorCamera.updateProjectionMatrix();
}

function showSpectatorGame(gameType, playerIndex) {
  const wrap = document.getElementById('spectatorGame');
  if (!wrap) return;
  stopSpectatorVideo();
  hideSpectatorGame();

  const gamePath = SPECTATOR_GAME_PATHS[gameType] || SPECTATOR_GAME_PATHS['blackjack'];
  const player = gameState.players[playerIndex];
  setSpectatorStatus(player ? `${player.name} is playing ${gameType}…` : `Playing ${gameType}…`);

  wrap.innerHTML = `<iframe id="spectatorGameFrame" src="${gamePath}"></iframe>`;
  wrap.style.display = 'block';
  const iframe = wrap.querySelector('iframe');

  iframe.onload = () => {
    // All games need time to load before initialization
    const initDelay = gameType === 'craps' ? 2000 : 1000;
    setTimeout(() => {
      try {
        const win = iframe.contentWindow;
        // Add iframe-mode class to body for spectator detection
        if (win.document && win.document.body) {
          win.document.body.classList.add('iframe-mode');
        }
        const balance = player ? player.money : 2500;
        const noop = () => {};
        if (gameType === 'blackjack' && win.initBlackjackMinigame) win.initBlackjackMinigame(iframe, balance, noop, player ? player.token : null);
        else if (gameType === 'poker' && win.initPokerMinigame) win.initPokerMinigame(iframe, balance, noop);
        else if (gameType === 'roulette' && win.initRouletteMinigame) win.initRouletteMinigame(iframe, balance, noop);
        else if (gameType === 'craps' && win.initCrapsMinigame) win.initCrapsMinigame(iframe, balance, noop);
        else if (gameType === 'slots' && win.initSlotsMinigame) win.initSlotsMinigame(iframe, balance, noop);
        else if (gameType === 'baccarat' && win.initBaccaratMinigame) win.initBaccaratMinigame(iframe, balance, noop, player ? player.token : null);
        else win.postMessage({ type: 'SET_BALANCE', balance }, '*');
      } catch (e) {
        console.warn('Spectator minigame init failed:', e);
      }
      startSpectatorDriver(gameType, iframe);
    }, initDelay);
  };
}

function hideSpectatorGame() {
  if (spectatorGameDriver) {
    clearInterval(spectatorGameDriver);
    spectatorGameDriver = null;
  }
  const wrap = document.getElementById('spectatorGame');
  if (wrap) {
    wrap.innerHTML = '';
    wrap.style.display = 'none';
  }
  updateSpectatorStatus();
}

// Click helper that works on BOTH HTML elements and SVG elements.
// el.click() doesn't exist on SVGElement, so betting areas drawn as SVG
// (craps table, baccarat felt) silently threw and aborted the whole step.
function casinoDomClick(doc, el) {
  if (!el) return false;
  try {
    const view = doc.defaultView || window;
    el.dispatchEvent(new view.MouseEvent('click', { bubbles: true, cancelable: true }));
    return true;
  } catch (e) {
    try { el.click(); return true; } catch (e2) { return false; }
  }
}

// Single auto-play step shared by the spectator driver and the fake-game
// fullscreen minigame. Clicks whatever the current game phase needs.
function runCasinoAutoStep(gameType, doc) {
  const click = (sel) => {
    const el = doc.querySelector(sel);
    if (el && !el.disabled) { casinoDomClick(doc, el); return true; }
    return false;
  };
  const clickRandom = (sel) => {
    const els = doc.querySelectorAll(sel);
    if (els.length) {
      const el = els[Math.floor(Math.random() * els.length)];
      if (el && !el.disabled) casinoDomClick(doc, el);
    }
  };

  switch (gameType) {
    case 'craps': {
      const totalBetEl = doc.getElementById('totalBet');
      const totalBet = totalBetEl ? (parseInt(totalBetEl.textContent, 10) || 0) : 0;
      const rollBtn = doc.getElementById('rollBtn');
      if (rollBtn && !rollBtn.disabled && totalBet > 0) {
        casinoDomClick(doc, rollBtn);
      } else if (totalBet === 0) {
        // No bets on the table - place a few so the roll actually happens
        for (let i = 0; i < 3; i++) clickRandom('.betting-area');
      }
      break;
    }
    case 'roulette':
      if (Math.random() < 0.5) clickRandom('[data-bet]');
      click('#spinBtn');
      break;
    case 'slots':
      click('#spin-btn');
      break;
    case 'baccarat': {
      const dealBtn = doc.getElementById('deal');
      if (!dealBtn) break;
      if (dealBtn.textContent.trim() === 'Deal') {
        // Betting phase - click the player's own token section (seat-active).
        // Chip clicks auto-place, so one click per chip value bets that amount.
        const seats = doc.querySelectorAll('.bet-spot.seat-active');
        const pick = seats.length ? seats[Math.floor(Math.random() * seats.length)] : doc.querySelector('.bet-spot');
        if (pick) casinoDomClick(doc, pick);
        if (Math.random() < 0.5) {
          const chip = doc.querySelector('#tray .chip');
          if (chip) casinoDomClick(doc, chip);
        }
      } else if (!dealBtn.disabled) {
        // Dealing/result phases - advance manual draw steps and new rounds
        casinoDomClick(doc, dealBtn);
      }
      break;
    }
    case 'blackjack':
      if (click('#btn-deal')) break;
      if (Math.random() < 0.6) click('#btn-hit');
      else click('#btn-stand');
      break;
    case 'poker':
      click('#btn');
      break;
    default:
      break;
  }
}

// Lightweight auto-player so the minigame visibly plays itself in the
// spectator box. Money is still resolved by simulateAICasinoOutcome.
function startSpectatorDriver(gameType, iframe) {
  if (spectatorGameDriver) clearInterval(spectatorGameDriver);
  
  // All games need initial time to load before auto-driver starts
  const initialDelay = gameType === 'craps' ? 3000 : 1500;
  
  setTimeout(() => {
    spectatorGameDriver = setInterval(() => {
      try {
        const doc = iframe.contentDocument;
        if (!doc) return;
        runCasinoAutoStep(gameType, doc);
      } catch (e) { /* iframe not ready */ }
    }, 2400);
  }, initialDelay);
}

// Realistic per-game auto-play durations (ms) - long enough for several
// visible moves/rounds, like a real player would take
const AUTO_CASINO_DURATIONS = {
  craps: 24000,
  roulette: 16000,
  slots: 12000,
  baccarat: 18000,
  blackjack: 20000,
  poker: 20000
};

// Launch a casino minigame for a fake/AI player in a fake game: the real
// fullscreen minigame opens and plays itself move-by-move, then closes and
// reports the ACTUAL balance result (not a simulation) via callback(outcome).
function launchAutoPlayCasinoGame(gameType, tile, player, callback) {
  const gamePaths = {
    'baccarat': 'Baccarat/index.html',
    'blackjack': 'Blackjack/blackjack.html',
    'poker': 'PokerFP/poker.html',
    'roulette': 'Roulette/index.html',
    'craps': 'Craps/craps-game.html',
    'slots': 'slotMachine/slot-machine.html'
  };
  const gamePath = gamePaths[gameType] || gamePaths['blackjack'];
  const gameLabel = gameType.charAt(0).toUpperCase() + gameType.slice(1);
  const startBalance = player.money;

  const casinoOverlay = document.createElement('div');
  casinoOverlay.className = 'casino-overlay';
  casinoOverlay.id = 'casinoOverlay';
  casinoOverlay.style.cssText = `
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background: rgba(0, 0, 0, 0.9);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 3000;
  `;

  casinoOverlay.innerHTML = `
    <div class="casino-container" style="width: 95%; height: 95%; max-width: 1400px; position: relative;">
      <div style="position: absolute; top: 10px; left: 10px; z-index: 10; background: rgba(0,0,0,0.7); color: #fff; padding: 8px 14px; border-radius: 8px; font-size: 14px; font-weight: 600; pointer-events: none; user-select: none;">${player.name} is playing ${gameLabel}…</div>
      <iframe id="casinoFrame" src="${gamePath}" inert style="width: 100%; height: 100%; border: none; border-radius: 0; pointer-events: none; user-select: none;"></iframe>
    </div>
  `;

  document.body.appendChild(casinoOverlay);
  window.casinoGameOpen = true;

  let finished = false;
  let autoDriver = null;
  let latestBalance = null;

  function finishAutoGame() {
    if (finished) return;
    finished = true;
    if (autoDriver) { clearInterval(autoDriver); autoDriver = null; }

    const iframe = document.getElementById('casinoFrame');
    const iframeWin = iframe ? iframe.contentWindow : null;
    const reported = iframeWin && Number.isFinite(iframeWin.__casinoBalance)
      ? iframeWin.__casinoBalance
      : (Number.isFinite(latestBalance) ? latestBalance : null);

    let outcome;
    if (reported !== null) {
      const finalMoney = Math.max(0, Math.round(reported * 100) / 100);
      const net = Math.round((finalMoney - startBalance) * 100) / 100;
      outcome = { bet: Math.min(startBalance, Math.abs(net)) || startBalance, net, won: net > 0, gameType };
    } else {
      // Iframe never reported a balance - fall back to simulation
      outcome = simulateAICasinoOutcome(player, gameType);
      outcome.gameType = gameType;
    }

    if (casinoOverlay.parentNode) casinoOverlay.parentNode.removeChild(casinoOverlay);
    window.casinoGameOpen = false;
    if (callback) callback(outcome);
  }

  const iframe = document.getElementById('casinoFrame');
  iframe.onload = () => {
    // All games need time to load before initialization
    const initDelay = gameType === 'craps' ? 2000 : 1000;
    setTimeout(() => {
      try {
        const iframeWindow = iframe.contentWindow;
        // Compact iframe layout so the whole minigame fits the container
        if (iframeWindow.document && iframeWindow.document.body) {
          iframeWindow.document.body.classList.add('iframe-mode');
        }
        const balanceCallback = (total) => { latestBalance = total; };
        if (gameType === 'blackjack' && iframeWindow.initBlackjackMinigame) iframeWindow.initBlackjackMinigame(iframe, startBalance, balanceCallback, player.token);
        else if (gameType === 'poker' && iframeWindow.initPokerMinigame) iframeWindow.initPokerMinigame(iframe, startBalance, balanceCallback);
        else if (gameType === 'roulette' && iframeWindow.initRouletteMinigame) iframeWindow.initRouletteMinigame(iframe, startBalance, balanceCallback);
        else if (gameType === 'craps' && iframeWindow.initCrapsMinigame) iframeWindow.initCrapsMinigame(iframe, startBalance, balanceCallback);
        else if (gameType === 'slots' && iframeWindow.initSlotsMinigame) iframeWindow.initSlotsMinigame(iframe, startBalance, balanceCallback);
        else if (gameType === 'baccarat' && iframeWindow.initBaccaratMinigame) iframeWindow.initBaccaratMinigame(iframe, startBalance, balanceCallback, player.token);
        else iframeWindow.postMessage({ type: 'SET_BALANCE', balance: startBalance }, '*');
      } catch (e) {
        console.error('[AUTO CASINO] Init error:', e);
      }

      // All games need initial delay before auto-driver starts to ensure realistic gameplay
      const driverDelay = gameType === 'craps' ? 3000 : 1500;
      setTimeout(() => {
        // Auto-play move-by-move until the game duration elapses
        autoDriver = setInterval(() => {
          try {
            const doc = iframe.contentDocument;
            if (doc) runCasinoAutoStep(gameType, doc);
          } catch (e) { /* iframe not ready */ }
        }, 2600);
      }, driverDelay);
    }, initDelay);
  };

  const duration = (AUTO_CASINO_DURATIONS[gameType] || 16000) + Math.random() * 4000;
  setTimeout(finishAutoGame, duration);
}

// Launch casino game for AI players - always show fullscreen overlay for spectating
function launchAICasinoGame(gameType, tile, player, callback) {
  console.log(`${player.name} played ${gameType} at ${tile.name} (simulated)`);

  // Always use fullscreen overlay for all players (fake or real) when spectating
  launchAutoPlayCasinoGame(gameType, tile, player, callback);
}

// Simulate an AI casino session: wagers a % of their bankroll and can win or lose.
// Returns { bet, net, won } where net is the profit/loss applied to player.money.
function simulateAICasinoOutcome(player, gameType) {
  const bankroll = Math.max(0, player.money || 0);
  if (bankroll <= 0) return { bet: 0, net: 0, won: false };

  // Bet 12-35% of current money - fake players push it (min $50, never more
  // than they have)
  let bet = Math.floor(bankroll * (0.12 + Math.random() * 0.23));
  bet = Math.max(50, Math.min(bet, bankroll));
  if (bet <= 0) return { bet: 0, net: 0, won: false };

  // House edge varies by game; win chance sits just under 50%
  const edge = { slots: 0.10, roulette: 0.04, craps: 0.02, blackjack: 0.01, poker: 0.03, baccarat: 0.01 }[gameType] || 0.04;
  const won = Math.random() < (0.5 - edge);
  const net = won
    ? Math.floor(bet * (0.6 + Math.random() * 1.9)) // profit ~0.6x-2.5x the bet
    : -bet;                                          // lose the stake
  return { bet, net, won };
}

function describeAICasinoOutcome(outcome, gameType) {
  const label = gameType.charAt(0).toUpperCase() + gameType.slice(1);
  if (outcome.bet <= 0) return `had no money to bet at ${label}`;
  if (outcome.net === 0) return `played ${label}`;
  return outcome.won
    ? `won $${outcome.net} at ${label}`
    : `lost $${Math.abs(outcome.net)} at ${label}`;
}

// Fake players talk trash (friendly trash) after a big casino win
const AI_BIG_WIN_LINES = [
  'dang that was close', 'lets gooo', "i'm on fire", 'someone stop me',
  'gg go next', 'feel the power', 'too easy', 'send it'
];

function aiChatBigWin(player) {
  const line = AI_BIG_WIN_LINES[Math.floor(Math.random() * AI_BIG_WIN_LINES.length)];
  addChatMessage(player.name, line);
  if (gameState.gameMode === 'multiplayer' && gameState.isHost) {
    sendToAll({ type: 'CHAT_MESSAGE', message: line, sender: player.name });
  }
}

// Spectator mute button handler
const spectatorMuteBtn = document.getElementById('spectatorMuteBtn');
if (spectatorMuteBtn) {
  // Initialize button to muted state since video starts muted
  spectatorMuteBtn.textContent = '🔇';
  spectatorMuteBtn.addEventListener('click', () => {
    const video = document.getElementById('spectatorVideo');
    if (video) {
      video.muted = !video.muted;
      spectatorMuteBtn.textContent = video.muted ? '🔇' : '🔊';
    }
  });
}

// Spectator close button handler
const spectatorCloseBtn = document.getElementById('spectatorCloseBtn');
if (spectatorCloseBtn) {
  spectatorCloseBtn.addEventListener('click', () => {
    const video = document.getElementById('spectatorVideo');
    if (video) {
      video.style.display = 'none';
      video.removeAttribute('src');
      video.load();
    }
    hideSpectatorGame();
  });
}

// Card OK button handler
document.getElementById('cardOkBtn').addEventListener('click', () => {
  const cardOverlay = document.getElementById('cardOverlay');
  const action = cardOverlay.dataset.cardAction;
  const amount = parseInt(cardOverlay.dataset.cardAmount) || 0;
  const position = parseInt(cardOverlay.dataset.cardPosition) || 0;
  const spaces = parseInt(cardOverlay.dataset.cardSpaces) || 0;
  const canRollAgain = cardOverlay.dataset.canRollAgain === 'true';
  
  const currentPlayer = gameState.players[gameState.currentPlayerIndex];
  
  cardOverlay.style.display = 'none';
  
  // Execute card action
  switch (action) {
    case 'advance_to':
      // Move to specific position
      const oldPosition = currentPlayer.position;
      let newPosition = position;

      // Calculate steps forward and backward to find shortest path
      const stepsForward = (newPosition - oldPosition + 40) % 40;
      const stepsBackward = (oldPosition - newPosition + 40) % 40;
      const useReverse = stepsBackward < stepsForward;

      switchAnimation(gameState.currentPlayerIndex, 'walk');
      animatePlayerMovement(gameState.currentPlayerIndex, oldPosition, newPosition, () => {
        currentPlayer.position = newPosition;
        switchAnimation(gameState.currentPlayerIndex, 'idle');
        broadcastPlayerMove(gameState.currentPlayerIndex, oldPosition, newPosition);
        handleLanding(currentPlayer, newPosition, canRollAgain);
      }, useReverse); // Use reverse if it's shorter
      break;

    case 'advance_to_nearest':
      // Find nearest tile of specified type
      const oldPositionNearest = currentPlayer.position;
      let nearestPosition = position;
      
      if (cardOverlay.dataset.type === 'railroad') {
        // Find nearest railroad (monorail)
        const railroadPositions = [5, 14];
        let nearestRailroad = railroadPositions[0];
        let minDistance = Math.abs(oldPositionNearest - railroadPositions[0]);
        
        for (let i = 1; i < railroadPositions.length; i++) {
          const distance = Math.abs(oldPositionNearest - railroadPositions[i]);
          if (distance < minDistance) {
            minDistance = distance;
            nearestRailroad = railroadPositions[i];
          }
        }
        nearestPosition = nearestRailroad;
        console.log(`Card: Advancing to nearest railroad at position ${nearestPosition}`);
      }

      switchAnimation(gameState.currentPlayerIndex, 'walk');
      animatePlayerMovement(gameState.currentPlayerIndex, oldPositionNearest, nearestPosition, () => {
        currentPlayer.position = nearestPosition;
        switchAnimation(gameState.currentPlayerIndex, 'idle');
        broadcastPlayerMove(gameState.currentPlayerIndex, oldPositionNearest, nearestPosition);
        handleLanding(currentPlayer, nearestPosition, canRollAgain);
      }, false);
      break;
      
    case 'gain_money':
      currentPlayer.money += amount;
      updatePlayerMoney();
      console.log(`${currentPlayer.name} gained $${amount} from card`);
      if (!canRollAgain) endTurn();
      else if (rollDiceBtn) rollDiceBtn.disabled = false;
      break;
      
    case 'pay_fine':
      currentPlayer.money -= amount;
      updatePlayerMoney();
      checkGameEnd();
      console.log(`${currentPlayer.name} paid $${amount} fine from card`);
      if (!canRollAgain) endTurn();
      else if (rollDiceBtn) rollDiceBtn.disabled = false;
      break;
      
    case 'pay_repairs':
      // Only charge if player has properties
      if (currentPlayer.properties && currentPlayer.properties.length > 0) {
        currentPlayer.money -= amount;
        updatePlayerMoney();
        checkGameEnd();
        console.log(`${currentPlayer.name} paid $${amount} for property repairs`);
      } else {
        console.log(`${currentPlayer.name} has no properties to repair, no charge`);
      }
      if (!canRollAgain) endTurn();
      else if (rollDiceBtn) rollDiceBtn.disabled = false;
      break;
      
    case 'go_to_jail':
      // Send to jail
      const jailFromPosition = currentPlayer.position;
      switchAnimation(gameState.currentPlayerIndex, 'walk');
      animatePlayerMovement(gameState.currentPlayerIndex, jailFromPosition, 10, () => {
        currentPlayer.position = 10;
        currentPlayer.isInJail = true;
        currentPlayer.jailTurns = 0;
        switchAnimation(gameState.currentPlayerIndex, 'idle');
        broadcastPlayerMove(gameState.currentPlayerIndex, jailFromPosition, 10);
        showJailUI('Go directly to Jail!', () => {
          endTurn();
        });
      }, false);
      break;

    case 'go_back':
      let backPosition = (currentPlayer.position - spaces + 40) % 40;
      const goBackFrom = currentPlayer.position;
      // Animate backwards movement
      switchAnimation(gameState.currentPlayerIndex, 'walk');
      animatePlayerMovement(gameState.currentPlayerIndex, goBackFrom, backPosition, () => {
        currentPlayer.position = backPosition;
        switchAnimation(gameState.currentPlayerIndex, 'idle');
        broadcastPlayerMove(gameState.currentPlayerIndex, goBackFrom, backPosition);
        handleLanding(currentPlayer, backPosition, canRollAgain);
      }, true); // true = reverse direction
      break;
      
    case 'get_out_of_jail':
      currentPlayer.getOutOfJailCards = (currentPlayer.getOutOfJailCards || 0) + 1;
      console.log(`${currentPlayer.name} got a Get Out of Jail Free card (now has ${currentPlayer.getOutOfJailCards})`);
      if (!canRollAgain) endTurn();
      else if (rollDiceBtn) rollDiceBtn.disabled = false;
      break;
      
    case 'pay_players':
      // Pay each other player
      gameState.players.forEach(player => {
        if (player !== currentPlayer) {
          player.money = Math.round((player.money + amount) * 100) / 100;
          currentPlayer.money -= amount;
        }
      });
      updatePlayerMoney();
      updatePlayersList();
      checkGameEnd();
      console.log(`${currentPlayer.name} paid $${amount} to each player`);
      if (!canRollAgain) endTurn();
      else if (rollDiceBtn) rollDiceBtn.disabled = false;
      break;
      
    case 'collect_from_players':
      // Collect from each other player
      gameState.players.forEach(player => {
        if (player !== currentPlayer) {
          player.money -= amount;
          currentPlayer.money += amount;
        }
      });
      updatePlayerMoney();
      updatePlayersList();
      checkGameEnd();
      console.log(`${currentPlayer.name} collected $${amount} from each player`);
      endTurn();
      break;
      
    default:
      endTurn();
  }

  syncMultiplayerMoney();
});

function playTileMedia(tile, isCasinoMinigame) {
  const propertyVideo = document.getElementById('propertyVideo');
  const propertyVideoContainer = propertyVideo.parentElement;

  const leftoverImage = document.getElementById('propertyImageFallback');
  if (leftoverImage) leftoverImage.remove();

  propertyVideo.onerror = null;
  propertyVideo.onended = null;
  propertyVideo.onplaying = null;

  const videos = (tile.videos || []).filter(Boolean);
  // For utilities, tax, and properties with images, prefer image over video if image is available
  const preferImage = ((tile.type === 'utility' || tile.type === 'tax') && tile.image) || (tile.image && !tile.isCasino);
  const canPlayVideo = videos.length > 0 && !isCasinoMinigame && !preferImage;

  if (!canPlayVideo) {
    propertyVideo.pause();
    propertyVideo.removeAttribute('src');
    propertyVideo.load();
    propertyVideo.style.display = 'none';

    // Show image if available
    if (tile.image) {
      const leftoverImage = document.getElementById('propertyImageFallback');
      if (leftoverImage) leftoverImage.remove();

      const img = document.createElement('img');
      img.id = 'propertyImageFallback';
      img.src = tile.image;

      // Add R2 fallback on error
      img.onerror = function() {
        let r2Fallback = null;
        if (tile.image === 'Images/water works.png') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Images/water%20works.png';
        } else if (tile.image === 'Images/yellow_light_bulb.jpg') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/Images/yellow_light_bulb.jpg';
        } else if (tile.image === 'Images/baccaratsmiling.jpg') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/baccaratsmiling.jpg';
        } else if (tile.image === 'Images/blackjacksmiling.jpg') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/blackjacksmiling.jpg';
        } else if (tile.image === 'Images/pokersmiling.jpg') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/pokersmiling.jpg';
        } else if (tile.image === 'Images/crapssmiling.jpg') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/crapssmiling.jpg';
        } else if (tile.image === 'Images/slotssmiling.jpg') {
          r2Fallback = 'https://pub-7e0044f8048c45d0a1c328e210708508.r2.dev/minigameImages/slotssmiling.jpg';
        }

        if (r2Fallback) {
          console.log(`Local property image failed, trying R2 fallback: ${r2Fallback}`);
          img.src = r2Fallback;
          img.onerror = null;
        }
      };

      propertyVideoContainer.appendChild(img);
    }
    return;
  }

  if (!window.recentlyPlayedVideos) {
    window.recentlyPlayedVideos = {};
  }

  const positionKey = tile.position;
  const recentlyPlayed = window.recentlyPlayedVideos[positionKey] || [];
  const maxRecent = Math.min(3, videos.length - 1); // Track last 3 videos (or fewer if not enough videos)

  let randomVideo;
  let attempts = 0;

  // Special handling for The Mirage: play first video on first visit, then randomize
  if (tile.name === 'The Mirage') {
    if (recentlyPlayed.length === 0) {
      randomVideo = videos[0]; // Always play TheMirage 1 first
      console.log(`The Mirage first visit: playing ${randomVideo}`);
    } else {
      // Subsequent visits: randomize but avoid recently played videos
      do {
        randomVideo = videos[Math.floor(Math.random() * videos.length)];
        attempts++;
      } while (recentlyPlayed.includes(randomVideo) && attempts < 20 && videos.length > 1);
      console.log(`The Mirage subsequent visit: playing ${randomVideo}`);
    }
  } else if (videoPreloadCache[tile.position] && videoPreloadCache[tile.position].src) {
    // Use preloaded video if available to leverage cache (unless it was recently played)
    const preloadedSrc = videoPreloadCache[tile.position].src;
    if (!recentlyPlayed.includes(preloadedSrc) || videos.length === 1) {
      randomVideo = preloadedSrc;
      console.log(`Using preloaded video: ${randomVideo}`);
    } else {
      // Preloaded video was recently played, pick a different one
      do {
        randomVideo = videos[Math.floor(Math.random() * videos.length)];
        attempts++;
      } while (recentlyPlayed.includes(randomVideo) && attempts < 20 && videos.length > 1);
    }
  } else {
    do {
      randomVideo = videos[Math.floor(Math.random() * videos.length)];
      attempts++;
    } while (recentlyPlayed.includes(randomVideo) && attempts < 20 && videos.length > 1);
  }

  // Don't update recentlyPlayed yet - wait until video successfully loads

  let currentVideoIndex = videos.indexOf(randomVideo);
  const startIndex = currentVideoIndex < 0 ? 0 : currentVideoIndex;
  const maxRetriesPerVideo = 2;
  const tried = new Set();

  function tryVideo(index, retryAttempt) {
    if (document.getElementById('propertyOverlay').style.display === 'none') return;

    // Clear any pending timeout before starting new load
    if (window.currentVideoRetryTimeout) {
      clearTimeout(window.currentVideoRetryTimeout);
      window.currentVideoRetryTimeout = null;
    }

    // Clear any loading timeout
    if (window.currentVideoLoadingTimeout) {
      clearTimeout(window.currentVideoLoadingTimeout);
      window.currentVideoLoadingTimeout = null;
    }

    // Clear any stall timeout
    if (window.currentVideoStallTimeout) {
      clearTimeout(window.currentVideoStallTimeout);
      window.currentVideoStallTimeout = null;
    }

    // Only pause if we're not on the first attempt of the first video
    // This prevents unnecessary resets that cause freezing
    if (retryAttempt > 0 || tried.size > 0) {
      propertyVideo.pause();
      propertyVideo.currentTime = 0;
    }

    const videoUrl = videos[index];
    propertyVideo.style.display = 'block';
    propertyVideo.muted = true; // Start muted to ensure autoplay works
    propertyVideo.volume = 1.0;
    propertyVideo.preload = 'auto'; // Ensure auto preloading for better buffering

    // Check if this video was preloaded (use decodeURIComponent for comparison to handle URL encoding)
    if (videoPreloadCache[tile.position] && Array.isArray(videoPreloadCache[tile.position])) {
      const preloadedVideos = videoPreloadCache[tile.position];
      const videoIndex = videos.indexOf(videoUrl);

      if (videoIndex >= 0 && preloadedVideos[videoIndex]) {
        const preloadedVideo = preloadedVideos[videoIndex];
        const normalizedPreloaded = decodeURIComponent(preloadedVideo.src);
        const normalizedUrl = decodeURIComponent(videoUrl);
        if (normalizedPreloaded === normalizedUrl) {
          console.log(`Using preloaded video ${videoIndex + 1}/${videos.length} for position ${tile.position}: ${videoUrl}`);
          // Copy the buffered data from preloaded video
          propertyVideo.src = preloadedVideo.src;
          propertyVideo.load();
          // Clear this specific video from cache since we're using it now
          preloadedVideos[videoIndex] = null;
        }
      }
    }

    let failHandled = false;
    const failOver = (error) => {
      if (failHandled) return;
      failHandled = true;
      console.log(`Video failed to load: ${videoUrl}`, error);

      // Mark this video as tried and move to next immediately
      tried.add(index);
      console.log(`Marked video ${index + 1}/${videos.length} as failed, total tried: ${tried.size}`);

      if (tried.size >= videos.length) {
        console.log('All videos failed, showing blank');
        propertyVideo.pause();
        propertyVideo.removeAttribute('src');
        propertyVideo.load();
        propertyVideo.style.display = 'none';
        return;
      }

      const nextIndex = (index + 1) % videos.length;
      // Skip to next index if it's already been tried
      let nextUntried = nextIndex;
      while (tried.has(nextUntried) && tried.size < videos.length) {
        nextUntried = (nextUntried + 1) % videos.length;
      }
      currentVideoIndex = nextUntried;
      console.log(`Trying next video at index ${nextUntried}`);
      tryVideo(nextUntried, 0);
      return;
    };

    propertyVideo.onerror = (e) => {
      console.log(`Video error for ${videoUrl}:`, e);
      // For any error, mark as tried and skip to next video immediately
      failOver(new Error('Video load error - skipping to next'));
    };
    propertyVideo.onended = function() {
      propertyVideo.pause();
      propertyVideo.currentTime = 0;
    };

    // Add a timeout to detect if video never starts playing (e.g., hangs on loading)
    window.currentVideoLoadingTimeout = setTimeout(() => {
      if (document.getElementById('propertyOverlay').style.display === 'none') return;
      console.log(`Video loading timeout for: ${videoUrl}`);
      failOver(new Error('Video loading timeout'));
    }, 30000); // Increased to 30 seconds for R2 CDN

    propertyVideo.src = videoUrl;
    propertyVideo.load();

    let videoHasStarted = false;
    let stallCount = 0;
    let bufferingCount = 0;

    propertyVideo.play().then(() => {
      console.log(`Video loaded successfully: ${videoUrl}`);
      window.currentVideoRetryTimeout = null;
      if (window.currentVideoLoadingTimeout) {
        clearTimeout(window.currentVideoLoadingTimeout);
        window.currentVideoLoadingTimeout = null;
      }
      videoHasStarted = true;
    }).catch(e => {
      console.log(`Video play error (attempt ${retryAttempt + 1}/${maxRetriesPerVideo}):`, e);
      if (window.currentVideoLoadingTimeout) {
        clearTimeout(window.currentVideoLoadingTimeout);
        window.currentVideoLoadingTimeout = null;
      }
      failOver(e);
    });

    propertyVideo.onplaying = () => {
      propertyVideo.muted = false; // Unmute once playing
      console.log(`Video started playing: ${videoUrl}`);
      videoHasStarted = true;
      stallCount = 0; // Reset stall count when playing
      bufferingCount = 0; // Reset buffering count when playing

      // Horseback Riding: only attach galloping audio to horse6.mp4 (the video with no sound)
      if (tile.name === 'Horseback Riding') {
        if (videoUrl.includes('horse6.mp4')) {
          if (!window.currentHorseSound) {
            const horseSound = new Audio('Sounds/pwlpl-horses-galloping-sound-effect-359257.mp3');
            horseSound.play().catch(e => console.log('Horse sound play error:', e));
            window.currentHorseSound = horseSound;
          }
        } else if (window.currentHorseSound) {
          window.currentHorseSound.pause();
          window.currentHorseSound.currentTime = 0;
          window.currentHorseSound = null;
        }
      }

      // Update recently played videos only when video successfully starts playing
      if (!window.recentlyPlayedVideos[positionKey]) {
        window.recentlyPlayedVideos[positionKey] = [];
      }
      const recentList = window.recentlyPlayedVideos[positionKey];
      // Remove this video if it's already in the list
      const existingIndex = recentList.indexOf(videoUrl);
      if (existingIndex > -1) {
        recentList.splice(existingIndex, 1);
      }
      // Add to end of list
      recentList.push(videoUrl);
      // Keep only the last maxRecent videos
      if (recentList.length > maxRecent) {
        recentList.shift();
      }
      console.log(`Updated recently played for position ${positionKey}:`, recentList);
    };

    propertyVideo.onwaiting = () => {
      bufferingCount++;
      console.log(`Video buffering: ${videoUrl} (buffering count: ${bufferingCount})`);
      // Only treat excessive buffering as error - increased threshold to be more lenient
      if (bufferingCount > 10 && videoHasStarted) {
        console.log(`Video buffering threshold exceeded: ${videoUrl}`);
        failOver(new Error('Excessive buffering'));
      }
    };

    propertyVideo.onstalled = (e) => {
      stallCount++;
      console.log(`Video stalled: ${videoUrl} (stall count: ${stallCount})`);

      // Only treat stall as error if video hasn't started playing yet OR if it stalls excessively
      // Once playing, allow many more stalls for normal network buffering - increased threshold
      if (!videoHasStarted || stallCount > 8) {
        console.log(`Video stall threshold exceeded: ${videoUrl}`);
        failOver(e);
      }
    };

    // Add oncanplay to detect when video is ready
    propertyVideo.oncanplay = () => {
      console.log(`Video can play: ${videoUrl}`);
      if (window.currentVideoLoadingTimeout) {
        clearTimeout(window.currentVideoLoadingTimeout);
        window.currentVideoLoadingTimeout = null;
      }
    };

    // Add oncanplaythrough to detect when video can play without buffering
    propertyVideo.oncanplaythrough = () => {
      console.log(`Video can play through without buffering: ${videoUrl}`);
      if (window.currentVideoLoadingTimeout) {
        clearTimeout(window.currentVideoLoadingTimeout);
        window.currentVideoLoadingTimeout = null;
      }
    };

  } // End of tryVideo function

  tryVideo(startIndex, 0);
}

// Show owned property UI
function showOwnedPropertyUI(tile, canRollAgain = false) {
  // Security check
  if (!isCurrentPlayerAllowedToInteract()) {
    return;
  }

  document.getElementById('propertyTitle').textContent = tile.name;
  document.getElementById('propertyAddress').textContent = tile.address || '';
  document.getElementById('propertyPrice').textContent = 'OWNED';
  document.getElementById('propertyRentValue').textContent = 'You own this property';

  const isCasinoMinigame = tile.isCasino && tile.casinoGame && tile.casinoGame !== 'baccarat';
  document.getElementById('propertyOverlay').style.display = 'flex';
  playTileMedia(tile, isCasinoMinigame);

  // Change button to just OK
  document.getElementById('propertyBuyBtn').style.display = 'none';
  document.getElementById('propertyPassBtn').textContent = 'OK';

  // Store canRollAgain state for button handler
  window.currentCanRollAgain = canRollAgain;
  
  document.getElementById('propertyPassBtn').onclick = () => {
    // Clean up video and image
    const propertyVideo = document.getElementById('propertyVideo');
    propertyVideo.pause();
    propertyVideo.currentTime = 0;
    propertyVideo.src = ''; // Clear the video source to prevent playback
    propertyVideo.load(); // Reload to clear any buffered data
    propertyVideo.style.display = 'block';

    // Clear any pending video retry timeouts
    if (window.currentVideoRetryTimeout) {
      clearTimeout(window.currentVideoRetryTimeout);
      window.currentVideoRetryTimeout = null;
    }

    // Clear any pending video loading timeout
    if (window.currentVideoLoadingTimeout) {
      clearTimeout(window.currentVideoLoadingTimeout);
      window.currentVideoLoadingTimeout = null;
    }

    // Clear any pending video stall timeout
    if (window.currentVideoStallTimeout) {
      clearTimeout(window.currentVideoStallTimeout);
      window.currentVideoStallTimeout = null;
    }
    
    // Stop horse sound if playing
    if (window.currentHorseSound) {
      window.currentHorseSound.pause();
      window.currentHorseSound.currentTime = 0;
      window.currentHorseSound = null;
    }
    
    // Remove any image fallback
    const imageFallback = document.getElementById('propertyImageFallback');
    if (imageFallback) {
      imageFallback.remove();
    }
    
    document.getElementById('propertyOverlay').style.display = 'none';
    // Reset buttons
    document.getElementById('propertyBuyBtn').style.display = 'inline-block';
    document.getElementById('propertyPassBtn').textContent = 'Pass';
    document.getElementById('propertyPassBtn').onclick = null;
    
    // Only end turn if player can't roll again (no doubles)
    if (!window.currentCanRollAgain) {
      endTurn();
    } else {
      // Re-enable roll button for player to roll again
      if (rollDiceBtn) {
        rollDiceBtn.disabled = false;
      }
    }
  };
  
  document.getElementById('propertyOverlay').style.display = 'flex';
}

// Show rent payment UI
function showRentPaymentUI(tile, owner, rent, canRollAgain = false) {
  // Security check
  if (!isCurrentPlayerAllowedToInteract()) {
    return;
  }

  document.getElementById('propertyTitle').textContent = tile.name;
  document.getElementById('propertyAddress').textContent = tile.address || '';
  document.getElementById('propertyPrice').textContent = `Rent: $${rent}`;
  document.getElementById('propertyRentValue').textContent = `Owned by ${owner.name}`;

  const isCasinoMinigame = tile.isCasino && tile.casinoGame && tile.casinoGame !== 'baccarat';
  document.getElementById('propertyOverlay').style.display = 'flex';
  playTileMedia(tile, isCasinoMinigame);

  // Change button to Pay Rent
  document.getElementById('propertyBuyBtn').style.display = 'none';
  document.getElementById('propertyPassBtn').textContent = 'Pay Rent';

  // Store canRollAgain state for button handler
  window.currentCanRollAgain = canRollAgain;

  document.getElementById('propertyPassBtn').onclick = () => {
    // Pay rent
    // In fake games, always use the human player regardless of current player index
    const playerPaying = gameState.isFakeGame ? gameState.players.find(p => p.isHuman) : gameState.players[gameState.currentPlayerIndex];
    if (!playerPaying) return;

    playerPaying.money -= rent;
    owner.money += rent;
    syncMultiplayerMoney();
    console.log(`${playerPaying.name} paid $${rent} rent to ${owner.name} for ${tile.name}`);
    addAIMove(playerPaying.name, `paid $${rent} rent to ${owner.name} for ${tile.name}`);
    addAIMove(owner.name, `collected $${rent} rent from ${playerPaying.name} for ${tile.name}`);

    // Clean up video and image
    const propertyVideo = document.getElementById('propertyVideo');
    propertyVideo.pause();
    propertyVideo.currentTime = 0;
    propertyVideo.src = '';
    propertyVideo.load();
    propertyVideo.style.display = 'block';

    // Clear any pending video retry timeouts
    if (window.currentVideoRetryTimeout) {
      clearTimeout(window.currentVideoRetryTimeout);
      window.currentVideoRetryTimeout = null;
    }

    // Clear any pending video loading timeout
    if (window.currentVideoLoadingTimeout) {
      clearTimeout(window.currentVideoLoadingTimeout);
      window.currentVideoLoadingTimeout = null;
    }

    // Clear any pending video stall timeout
    if (window.currentVideoStallTimeout) {
      clearTimeout(window.currentVideoStallTimeout);
      window.currentVideoStallTimeout = null;
    }

    // Stop horse sound if playing
    if (window.currentHorseSound) {
      window.currentHorseSound.pause();
      window.currentHorseSound.currentTime = 0;
      window.currentHorseSound = null;
    }

    // Remove any image fallback
    const imageFallback = document.getElementById('propertyImageFallback');
    if (imageFallback) {
      imageFallback.remove();
    }

    document.getElementById('propertyOverlay').style.display = 'none';
    // Reset buttons
    document.getElementById('propertyBuyBtn').style.display = 'inline-block';
    document.getElementById('propertyPassBtn').textContent = 'Pass';
    document.getElementById('propertyPassBtn').onclick = null;

    updatePlayerMoney();
    updatePlayersList();
    checkGameEnd();

    // Only end turn if player can't roll again (no doubles)
    if (!window.currentCanRollAgain) {
      endTurn();
    } else {
      // Re-enable roll button for player to roll again
      if (rollDiceBtn) {
        rollDiceBtn.disabled = false;
      }
    }
  };

  document.getElementById('propertyOverlay').style.display = 'flex';
}

// Security check: ensure current player is allowed to interact
function isCurrentPlayerAllowedToInteract() {
  const currentPlayer = gameState.players[gameState.currentPlayerIndex];

  // Don't allow AI interaction at all - AI should auto-execute without UI
  if (currentPlayer.isAI) {
    return false;
  }

  // In fake games, allow human player to interact regardless of whose turn it is
  // (since the human is controlling the game)
  if (gameState.isFakeGame) {
    return true;
  }

  // In multiplayer mode, ensure it's the local player's turn
  if (gameState.gameMode === 'multiplayer') {
    const localPlayerIndex = Number.isFinite(gameState.myPlayerIndex) ? gameState.myPlayerIndex : (gameState.isHost ? 0 : 1);
    if (gameState.currentPlayerIndex !== localPlayerIndex) {
      console.error('Security: Player attempted to interact on opponent\'s turn');
      return false;
    }
  }

  return true;
}

// Show property purchase UI
function showPropertyPurchaseUI(tile, player, position, canRollAgain = false) {
  // Security check
  if (!isCurrentPlayerAllowedToInteract()) {
    return;
  }

  document.getElementById('propertyTitle').textContent = tile.name;
  document.getElementById('propertyAddress').textContent = tile.address || '';
  document.getElementById('propertyPrice').textContent = `$${tile.price}`;

  // Display base rent (first value in array)
  let rent = 0;
  if (tile.rent && tile.rent.length > 0) {
    rent = tile.rent[0];
  } else {
    rent = Math.floor(tile.price * 0.1);
  }
  document.getElementById('propertyRentValue').textContent = `$${rent}`;

  // Use purchaseLabel if available, otherwise default to "Buy"
  const buyBtnText = tile.purchaseLabel || 'Buy';
  document.getElementById('propertyBuyBtn').textContent = buyBtnText;

  const isCasinoMinigame = tile.isCasino && tile.casinoGame && tile.casinoGame !== 'baccarat';
  document.getElementById('propertyOverlay').style.display = 'flex';
  playTileMedia(tile, isCasinoMinigame);


  // Disable roll dice button while property UI is open
  if (rollDiceBtn) {
    rollDiceBtn.disabled = true;
  }

  // Store current tile and player for button handlers
  window.currentPropertyTile = tile;
  window.currentPropertyPlayer = player;
  window.currentCanRollAgain = canRollAgain;
}

// Property purchase button handlers
document.getElementById('propertyBuyBtn').addEventListener('click', () => {
  const tile = window.currentPropertyTile;
  const player = window.currentPropertyPlayer;
  
  // Stop video and audio before closing overlay
  const propertyVideo = document.getElementById('propertyVideo');
  propertyVideo.pause();
  propertyVideo.currentTime = 0;
  propertyVideo.src = ''; // Clear the video source to prevent playback
  propertyVideo.load(); // Reload to clear any buffered data
  propertyVideo.style.display = 'block';

  // Clear any pending video retry timeouts
  if (window.currentVideoRetryTimeout) {
    clearTimeout(window.currentVideoRetryTimeout);
    window.currentVideoRetryTimeout = null;
  }

  // Clear any pending video loading timeout
  if (window.currentVideoLoadingTimeout) {
    clearTimeout(window.currentVideoLoadingTimeout);
    window.currentVideoLoadingTimeout = null;
  }

  // Clear any pending video stall timeout
  if (window.currentVideoStallTimeout) {
    clearTimeout(window.currentVideoStallTimeout);
    window.currentVideoStallTimeout = null;
  }

  // Stop horse sound if playing
  if (window.currentHorseSound) {
    window.currentHorseSound.pause();
    window.currentHorseSound.currentTime = 0;
    window.currentHorseSound = null;
  }

  // Remove any image fallback
  const imageFallback = document.getElementById('propertyImageFallback');
  if (imageFallback) {
    imageFallback.remove();
  }

  if (tile && player && player.money >= tile.price) {
    player.money -= tile.price;
    player.properties.push(tile.position);
    syncMultiplayerMoney();

    // Let everyone know this property is now owned (for rent)
    if (gameState.gameMode === 'multiplayer') {
      sendToAll({
        type: 'PLAYER_ACTION',
        action: 'PROPERTY_PURCHASE',
        position: tile.position,
        propertyName: tile.name,
        playerIndex: gameState.currentPlayerIndex
      });
    }

    console.log(`${player.name} bought ${tile.name} for $${tile.price}`);
    addAIMove(player.name, `bought ${tile.name} for $${tile.price}`);
    updatePlayerMoney();
    updatePlayersList();
    updatePropertiesList();
    checkGameEnd();
  }
  
  document.getElementById('propertyOverlay').style.display = 'none';
  
  // Only end turn if player can't roll again (no doubles)
  if (!window.currentCanRollAgain) {
    endTurn();
  } else {
    // Re-enable roll button for player to roll again
    if (rollDiceBtn) {
      rollDiceBtn.disabled = false;
      window.turnCompleting = false; // Reset turn completing flag for doubles
    }
  }
});

document.getElementById('propertyPassBtn').addEventListener('click', () => {
  // Only log a "passed" move for the actual Pass action (not OK / Pay Rent)
  if (document.getElementById('propertyPassBtn').textContent.trim() === 'Pass') {
    const passPlayer = window.currentPropertyPlayer;
    const passTile = window.currentPropertyTile;
    if (passPlayer && passTile) {
      addAIMove(passPlayer.name, `passed on ${passTile.name}`);
    }
  }

  // Stop video and audio before closing overlay
  const propertyVideo = document.getElementById('propertyVideo');
  propertyVideo.pause();
  propertyVideo.currentTime = 0;
  propertyVideo.src = ''; // Clear the video source to prevent playback
  propertyVideo.load(); // Reload to clear any buffered data
  propertyVideo.style.display = 'block';

  // Clear any pending video retry timeouts
  if (window.currentVideoRetryTimeout) {
    clearTimeout(window.currentVideoRetryTimeout);
    window.currentVideoRetryTimeout = null;
  }

  // Clear any pending video loading timeout
  if (window.currentVideoLoadingTimeout) {
    clearTimeout(window.currentVideoLoadingTimeout);
    window.currentVideoLoadingTimeout = null;
  }

  // Clear any pending video stall timeout
  if (window.currentVideoStallTimeout) {
    clearTimeout(window.currentVideoStallTimeout);
    window.currentVideoStallTimeout = null;
  }

  // Stop horse sound if playing
  if (window.currentHorseSound) {
    window.currentHorseSound.pause();
    window.currentHorseSound.currentTime = 0;
    window.currentHorseSound = null;
  }
  
  // Remove any image fallback
  const imageFallback = document.getElementById('propertyImageFallback');
  if (imageFallback) {
    imageFallback.remove();
  }
  
  document.getElementById('propertyOverlay').style.display = 'none';
  
  // Only end turn if player can't roll again (no doubles)
  if (!window.currentCanRollAgain) {
    endTurn();
  } else {
    // Re-enable roll button for player to roll again
    if (rollDiceBtn) {
      rollDiceBtn.disabled = false;
    }
  }
});

// End current turn and move to next player
function endTurn() {
  // Prevent multiple endTurn calls per turn
  if (window.turnEnded) {
    console.log('endTurn already called for this turn, ignoring');
    return;
  }
  window.turnEnded = true;

  // Clear rolling and turn completion states
  isRolling = false;
  window.turnCompleting = false;
  window.diceProcessed = false;
  window.aiRollScheduled = false;

  // Move to next player
  gameState.currentPlayerIndex = (gameState.currentPlayerIndex + 1) % gameState.players.length;

  // Skip bankrupt/eliminated players - they never take another turn
  let skipGuard = 0;
  while (skipGuard++ < gameState.players.length) {
    const candidate = gameState.players[gameState.currentPlayerIndex];
    if (!candidate || (candidate.money > 0 && !candidate.eliminated)) break;
    gameState.currentPlayerIndex = (gameState.currentPlayerIndex + 1) % gameState.players.length;
  }

  // Reset turn-ended flag for the next player's turn
  setTimeout(() => {
    window.turnEnded = false;
  }, 100);

  // In multiplayer mode, broadcast turn change to all players
  if (gameState.gameMode === 'multiplayer') {
    sendToAll({
      type: 'TURN_CHANGE',
      playerIndex: gameState.currentPlayerIndex
    });
  }

  // Update UI for new player
  updatePlayersList();
  updatePlayerMoney();
  updatePlayerViewIndicator();

  // Always disable roll dice button initially (will be enabled when ready)
  if (rollDiceBtn) {
    rollDiceBtn.disabled = true;
  }

  // Game is over - don't schedule any more turns
  if (window.gameOverShown) return;

  // Defensively skip any eliminated/bankrupt player that slipped through
  let defendGuard = 0;
  while (defendGuard++ < gameState.players.length) {
    const p = gameState.players[gameState.currentPlayerIndex];
    if (!p || (!p.eliminated && p.money > 0)) break;
    gameState.currentPlayerIndex = (gameState.currentPlayerIndex + 1) % gameState.players.length;
  }

  // Get next player
  const nextPlayer = gameState.players[gameState.currentPlayerIndex];

  // Spectator shows/hides based on whose turn it is (hidden on your own turn)
  updateSpectatorPanel();

  // In multiplayer, only the host simulates AI turns and broadcasts the
  // results - guests treat AI seats like any other remote player
  const simulateAI = gameState.gameMode !== 'multiplayer' || gameState.isHost;

  // If next player is AI, auto-roll
  if (nextPlayer && nextPlayer.isAI && simulateAI) {
    console.log(`Next player: ${nextPlayer.name} (AI), will roll in 2 seconds`);
    setSpectatorStatus(`${nextPlayer.name} is taking their turn…`);
    console.log(`[AI ROLL DEBUG] isRolling: ${isRolling}, turnCompleting: ${window.turnCompleting}, aiRollScheduled: ${window.aiRollScheduled}`);

    // Set flag to prevent multiple AI rolls
    window.aiRollScheduled = true;

    // Bigger randomized delay for fake players to feel more natural
    const aiRollDelay = 2000 + Math.random() * 3000;

    setTimeout(() => {
      // Double-check it's still the AI's turn and turn is not completing
      const currentPlayerCheck = gameState.players[gameState.currentPlayerIndex];
      console.log(`[AI ROLL DEBUG] Timeout check - is AI: ${currentPlayerCheck?.isAI}, turnCompleting: ${window.turnCompleting}, isRolling: ${isRolling}`);
      
      if (!currentPlayerCheck || !currentPlayerCheck.isAI || window.turnCompleting || isRolling) {
        console.log('AI turn cancelled - no longer AI\'s turn or turn still completing');
        window.aiRollScheduled = false;
        return;
      }

      console.log(`${nextPlayer.name} (AI) attempting to roll - diceLoaded: ${diceLoaded}, isRolling: ${isRolling}, physicsWorld: ${!!physicsWorld}, diceBody1: ${!!diceBody1}, diceBody2: ${!!diceBody2}`);
      console.log(`[AI ROLL DEBUG] About to call roll3DDice for AI`);
      if (diceLoaded && !isRolling && physicsWorld && diceBody1 && diceBody2) {
        window.aiRollScheduled = false;
        roll3DDice();
      } else {
        console.log('Dice not ready yet, retrying shortly...');
        setTimeout(() => {
          // Triple-check it's still the AI's turn and turn is not completing
          const currentPlayerCheck2 = gameState.players[gameState.currentPlayerIndex];
          if (!currentPlayerCheck2 || !currentPlayerCheck2.isAI || window.turnCompleting) {
            console.log('AI retry cancelled - no longer AI\'s turn or turn still completing');
            window.aiRollScheduled = false;
            return;
          }

          console.log(`${nextPlayer.name} (AI) retry - diceLoaded: ${diceLoaded}, isRolling: ${isRolling}`);
          if (diceLoaded && !isRolling && physicsWorld && diceBody1 && diceBody2) {
            window.aiRollScheduled = false;
            roll3DDice();
          } else {
            console.log('Dice still not ready, forcing roll anyway');
            // Force roll anyway to prevent softlock
            isRolling = false;
            window.aiRollScheduled = false;
            roll3DDice();
          }
        }, 800);
      }
    }, aiRollDelay);
  } else if (nextPlayer && nextPlayer.isInJail && nextPlayer.isHuman) {
    // Human player in jail - show jail options UI immediately
    showJailOptionsUI();
    if (rollDiceBtn) {
      rollDiceBtn.disabled = true;
    }
  } else if (nextPlayer && nextPlayer.isInJail && nextPlayer.isAI && simulateAI) {
    // AI in jail - handle automatically
    handleAIInJail(nextPlayer);
    if (rollDiceBtn) {
      rollDiceBtn.disabled = true;
    }
  } else if (nextPlayer && nextPlayer.isHuman) {
    // Enable roll dice button for human player
    if (rollDiceBtn) {
      rollDiceBtn.disabled = false;
    }
  }
}

// Initialize Three.js when DOM is loaded
document.addEventListener('DOMContentLoaded', () => {
  initThreeJS();

  // Mobile menu handlers
  const burgerBtn = document.getElementById('burgerBtn');
  const mobileMenu = document.getElementById('mobileMenu');
  const closeMobileMenu = document.getElementById('closeMobileMenu');

  if (burgerBtn && mobileMenu && closeMobileMenu) {
    burgerBtn.addEventListener('click', () => {
      mobileMenu.classList.add('open');
    });

    closeMobileMenu.addEventListener('click', () => {
      mobileMenu.classList.remove('open');
    });

    // Close menu when clicking outside
    document.addEventListener('click', (e) => {
      if (!mobileMenu.contains(e.target) && !burgerBtn.contains(e.target)) {
        mobileMenu.classList.remove('open');
      }
    });
  }

  // Sync mobile menu with game data
  function syncMobileMenu() {
    const mobilePlayersList = document.getElementById('mobilePlayersList');
    const playersList = document.getElementById('playersList');
    if (mobilePlayersList && playersList) {
      mobilePlayersList.innerHTML = playersList.innerHTML;
    }

    const mobileAiMoves = document.getElementById('mobileAiMoves');
    const aiMoves = document.getElementById('aiMoves');
    if (mobileAiMoves && aiMoves) {
      mobileAiMoves.innerHTML = aiMoves.innerHTML;
    }

    const mobilePropertiesList = document.getElementById('mobilePropertiesList');
    const myProperties = document.getElementById('myProperties');
    if (mobilePropertiesList && myProperties) {
      mobilePropertiesList.innerHTML = myProperties.innerHTML;
    }

    const mobileBalanceValue = document.getElementById('mobileBalanceValue');
    const balanceValue = document.getElementById('playerMoney');
    if (mobileBalanceValue && balanceValue) {
      mobileBalanceValue.textContent = balanceValue.textContent;
    }
  }

  // Update mobile menu when game state changes
  const originalUpdatePlayersList = updatePlayersList;
  updatePlayersList = function() {
    originalUpdatePlayersList();
    syncMobileMenu();
  };

  const originalUpdatePlayerMoney = updatePlayerMoney;
  updatePlayerMoney = function() {
    originalUpdatePlayerMoney();
    syncMobileMenu();
  };

  const originalUpdatePropertiesList = updatePropertiesList;
  updatePropertiesList = function() {
    originalUpdatePropertiesList();
    syncMobileMenu();
  };

  // Mobile roll dice button (header version)
  const mobileRollDiceBtn = document.getElementById('mobileRollDiceBtn');
  if (mobileRollDiceBtn) {
    mobileRollDiceBtn.addEventListener('click', () => {
      if (rollDiceBtn && !rollDiceBtn.disabled) {
        rollDiceBtn.click();
      }
    });
  }

  // Mobile end turn button
  const mobileEndTurnBtn = document.getElementById('mobileEndTurnBtn');
  if (mobileEndTurnBtn) {
    mobileEndTurnBtn.addEventListener('click', () => {
      endTurn();
    });
  }

  // Handle window resize for mobile detection
  window.addEventListener('resize', () => {
    const wasMobile = window.isMobileView;
    window.isMobileView = window.innerWidth <= 768;

    if (wasMobile !== window.isMobileView) {
      window.cameraFollowMode = false; // Disabled - keep board centered on mobile
      if (orbitControls) {
        orbitControls.enabled = !window.cameraFollowMode;
      }
      // Adjust camera height when switching between mobile/desktop
      const cameraHeight = window.innerWidth <= 768 ? 13 : 9;
      threeCamera.position.set(0, cameraHeight, 0);
      threeCamera.updateProjectionMatrix();

      // Reset camera when switching modes
      if (!window.cameraFollowMode) {
        threeCamera.position.set(0, cameraHeight, 0);
        threeCamera.lookAt(0, 0, 0);
        if (orbitControls) {
          orbitControls.target.set(0, 0, 0);
        }
      }
    }
  });

  // Jail UI handlers
  document.getElementById('jailProceedBtn').addEventListener('click', () => {
    const currentPlayer = gameState.players[gameState.currentPlayerIndex];
    
    // Only allow human to click proceed during their turn
    if (currentPlayer && currentPlayer.isAI) {
      console.log('Jail proceed blocked - it is AI\'s turn');
      return;
    }
    
    document.getElementById('jailOverlay').style.display = 'none';

    // Clear jail fallback timeout if active
    if (window.currentJailFallbackTimeout) {
      clearTimeout(window.currentJailFallbackTimeout);
      window.currentJailFallbackTimeout = null;
    }

    // Stop jail video
    const jailVideo = document.getElementById('jailVideo');
    if (jailVideo) {
      jailVideo.pause();
      jailVideo.currentTime = 0;
    }

    endTurn();
  });

  document.getElementById('jailPayBtn').addEventListener('click', () => {
    const currentPlayer = gameState.players[gameState.currentPlayerIndex];

    // Clear jail fallback timeout if active
    if (window.currentJailFallbackTimeout) {
      clearTimeout(window.currentJailFallbackTimeout);
      window.currentJailFallbackTimeout = null;
    }

    // Check if player has get out of jail cards first
    if (currentPlayer.getOutOfJailCards && currentPlayer.getOutOfJailCards > 0) {
      document.getElementById('jailPayOverlay').style.display = 'none';

      // Stop jail video if playing
      const jailVideo = document.getElementById('jailVideo');
      if (jailVideo) {
        jailVideo.pause();
        jailVideo.currentTime = 0;
      }

      // Use get out of jail card instead of paying
      currentPlayer.getOutOfJailCards--;
      currentPlayer.isInJail = false;
      currentPlayer.jailTurns = 0;
      console.log(`${currentPlayer.name} used Get Out of Jail Free card (now has ${currentPlayer.getOutOfJailCards})`);
      updatePlayerMoney();
      checkGameEnd();

      // Disable button while rolling
      if (rollDiceBtn) {
        rollDiceBtn.disabled = true;
      }

      roll3DDice();
    } else if (currentPlayer.money >= 50) {
      document.getElementById('jailPayOverlay').style.display = 'none';

      // Stop jail video if playing
      const jailVideo = document.getElementById('jailVideo');
      if (jailVideo) {
        jailVideo.pause();
        jailVideo.currentTime = 0;
      }

      // Player pays, gets out of jail, and rolls dice
      currentPlayer.money -= 50;
      syncMultiplayerMoney();
      currentPlayer.isInJail = false;
      currentPlayer.jailTurns = 0;
      updatePlayerMoney();
      checkGameEnd();

      // Disable button while rolling
      if (rollDiceBtn) {
        rollDiceBtn.disabled = true;
      }

      roll3DDice();
    }
  });

  document.getElementById('jailSkipBtn').addEventListener('click', () => {
    const currentPlayer = gameState.players[gameState.currentPlayerIndex];

    // Clear jail fallback timeout if active
    if (window.currentJailFallbackTimeout) {
      clearTimeout(window.currentJailFallbackTimeout);
      window.currentJailFallbackTimeout = null;
    }

    document.getElementById('jailPayOverlay').style.display = 'none';

    // Stop jail video if playing
    const jailVideo = document.getElementById('jailVideo');
    if (jailVideo) {
      jailVideo.pause();
      jailVideo.currentTime = 0;
    }

    // Player skips turn, stays in jail
    currentPlayer.jailTurns++;
    if (currentPlayer.jailTurns >= 3) {
      // After 3 turns, must pay
      if (currentPlayer.money >= 50) {
        currentPlayer.money -= 50;
        syncMultiplayerMoney();
        currentPlayer.isInJail = false;
        currentPlayer.jailTurns = 0;
        updatePlayerMoney();
        checkGameEnd();
      }
    }
    
    endTurn();
  });
});

// ===== UI EVENT LISTENERS =====

// Chat functionality
if (sendChatBtn && chatInput) {
  sendChatBtn.addEventListener('click', () => {
    const message = chatInput.value.trim();
    if (message) {
      addChatMessage('You', message);
      chatInput.value = '';

      // Send chat message to all players in multiplayer mode
      // (guests send to host who relays; host sends to every guest)
      if (gameState.gameMode === 'multiplayer') {
        const myName = (gameState.isHost
          ? 'Player 1'
          : (gameState.lobbyRoster[gameState.myPlayerIndex]?.name || 'Player 2'));
        sendToAll({
          type: 'CHAT_MESSAGE',
          message: message,
          sender: myName
        });
      }
    }
  });

  chatInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
      sendChatBtn.click();
    }
  });
}

// ===== MULTIPLAYER GROUP VIDEO CALL (PeerJS mesh) =====
// Opt-in group call: anyone can start one. Other players see a "Join Call"
// button and choose to join; once in, they get "Leave Call". The host keeps
// the authoritative member list (CALL_STATE) and everyone meshes directly.

const SELF_TILE_ID = '__self__';

function setCallStatus(msg) {
  document.querySelectorAll('.video-status').forEach(el => { el.textContent = msg; });
}

// Button labels/visibility follow call state:
//   idle            -> "Start Call"
//   call active     -> "Join Call" (you're not in it)
//   you're in call  -> "Leave Call"
function refreshCallButtons() {
  document.querySelectorAll('.js-video-start').forEach(b => {
    b.style.display = gameState.inCall ? 'none' : '';
    b.textContent = gameState.callActive ? 'Join Call' : 'Start Call';
  });
  document.querySelectorAll('.js-video-end').forEach(b => {
    b.style.display = gameState.inCall ? '' : 'none';
    b.textContent = 'Leave Call';
  });
  const callVisible = gameState.inCall || gameState.callActive;
  document.body.classList.toggle('video-call-active', callVisible);
  const mobileMenu = document.getElementById('mobileMenu');
  if (mobileMenu) {
    mobileMenu.classList.toggle('video-call-active', callVisible);
    if (callVisible) mobileMenu.classList.remove('open'); // Close the menu
  }
  document.querySelectorAll('.minimize-video-btn').forEach(b => { b.style.display = callVisible ? 'flex' : 'none'; });
}

function getLocalStream() {
  if (!gameState.localStreamPromise) {
    gameState.localStreamPromise = navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  }
  return gameState.localStreamPromise;
}

function selfCallName() {
  if (gameState.isHost) {
    return (gameState.lobbyRoster[0] && gameState.lobbyRoster[0].name) || 'Player 1';
  }
  const entry = gameState.lobbyRoster && gameState.lobbyRoster[gameState.myPlayerIndex];
  return (entry && entry.name) || 'You';
}

// ----- Call membership (host is authoritative, broadcasts CALL_STATE) -----

function addCallMember(peerId, name) {
  gameState.callMembers = (gameState.callMembers || []).filter(m => m && m.peerId !== peerId);
  gameState.callMembers.push({ peerId, name: name || 'Player' });
  gameState.callActive = gameState.callMembers.length > 0;
}

function removeCallMember(peerId) {
  gameState.callMembers = (gameState.callMembers || []).filter(m => m && m.peerId !== peerId);
  gameState.callActive = gameState.callMembers.length > 0;
}

function setCallMembers(members) {
  gameState.callMembers = Array.isArray(members) ? members.filter(m => m && m.peerId) : [];
  gameState.callActive = gameState.callMembers.length > 0;
  syncCallMembership();
  // The call ended for everyone - drop out locally if we're still in it
  if (!gameState.callActive && gameState.inCall) {
    leaveCall();
  }
}

function broadcastCallState() {
  if (gameState.isHost) {
    sendToAll({ type: 'CALL_STATE', members: gameState.callMembers });
  }
}

// Other call members (excludes self)
function getCallPeers() {
  return (gameState.callMembers || []).filter(m => m && m.peerId && m.peerId !== gameState.myPeerId);
}

function callPeerName(peerId) {
  if (peerId === SELF_TILE_ID || peerId === gameState.myPeerId) return 'You';
  const hit = (gameState.callMembers || []).find(m => m && m.peerId === peerId);
  if (hit) return hit.name || 'Player';
  const lobbyHit = (gameState.lobbyRoster || []).find(e => e &&
    (e.peerId === peerId || (e.peerId === 'host' && peerId === gameState.gameId)));
  return lobbyHit ? lobbyHit.name : 'Player';
}

// ----- Dynamic video tiles (one per participant, in every panel's grid) -----

function eachVideoGrid(fn) {
  document.querySelectorAll('.video-grid').forEach(fn);
}

function refreshVideoGrid() {
  eachVideoGrid(grid => {
    grid.dataset.count = grid.querySelectorAll('.video-tile').length;
    grid.querySelectorAll('.video-grid-placeholder, .video-screen-placeholder').forEach(el => el.remove());
    if (grid.dataset.count === '0') {
      // Default: one blank video screen
      const blank = document.createElement('div');
      blank.className = 'video-screen-placeholder';
      grid.appendChild(blank);
    } else if (gameState.inCall && grid.dataset.count === '1') {
      const ph = document.createElement('div');
      ph.className = 'video-grid-placeholder';
      ph.textContent = 'Waiting for players to join…';
      grid.appendChild(ph);
    }
  });
}

function upsertVideoTile(id, name) {
  eachVideoGrid(grid => {
    if (grid.querySelector(`.video-tile[data-peer="${id}"]`)) return;
    const tile = document.createElement('div');
    tile.className = 'video-tile';
    tile.dataset.peer = id;
    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    if (id === SELF_TILE_ID) video.muted = true;
    const label = document.createElement('span');
    label.className = 'video-tile-name';
    label.textContent = name || 'Player';
    tile.appendChild(video);
    tile.appendChild(label);
    grid.appendChild(tile);
  });
  refreshVideoGrid();
}

function setVideoTileStream(id, stream) {
  eachVideoGrid(grid => {
    const tile = grid.querySelector(`.video-tile[data-peer="${id}"]`);
    if (tile) {
      const video = tile.querySelector('video');
      if (video) video.srcObject = stream;
    }
  });
}

function removeVideoTile(id) {
  eachVideoGrid(grid => {
    const tile = grid.querySelector(`.video-tile[data-peer="${id}"]`);
    if (tile) tile.remove();
  });
  refreshVideoGrid();
}

// Reconcile tiles + mesh legs with the authoritative member list
function syncCallMembership() {
  const memberIds = new Set(getCallPeers().map(m => m.peerId));
  if (gameState.inCall) {
    getCallPeers().forEach(m => upsertVideoTile(m.peerId, callPeerName(m.peerId)));
    initiateMeshCalls();
  }
  // Drop tiles for people who left the call (or everyone if we left)
  eachVideoGrid(grid => {
    grid.querySelectorAll('.video-tile').forEach(tile => {
      const pid = tile.dataset.peer;
      if (pid === SELF_TILE_ID) return;
      if (!gameState.inCall || !memberIds.has(pid)) tile.remove();
    });
  });
  refreshVideoGrid();
  refreshCallButtons();
  updateCallStatus();
}

// ----- Mesh call management -----

function updateCallStatus() {
  if (!gameState.inCall) {
    setCallStatus(gameState.callActive ? 'Call in progress - press Join Call' : 'Not connected');
    return;
  }
  const total = Math.max(gameState.callMembers.length, Object.keys(gameState.calls).length + 1);
  setCallStatus(`In call (${total})`);
}

function registerCall(call, peerId) {
  gameState.calls[peerId] = call;
  upsertVideoTile(peerId, callPeerName(peerId));
  call.on('stream', (stream) => {
    setVideoTileStream(peerId, stream);
    updateCallStatus();
  });
  call.on('close', () => {
    if (gameState.calls[peerId] === call) {
      delete gameState.calls[peerId];
      removeVideoTile(peerId);
      updateCallStatus();
    }
  });
  call.on('error', (err) => console.error('Video call error:', peerId, err));
  updateCallStatus();
}

// Each pair of participants connects directly; the lower peer ID initiates
// so both sides deterministically agree on who calls whom (no glare).
function initiateMeshCalls() {
  if (!gameState.peer || !gameState.localStream || !gameState.myPeerId) return;
  if (!gameState.inCall) return;
  const myId = gameState.myPeerId;
  getCallPeers().forEach(p => {
    if (!p || !p.peerId || p.peerId === myId) return;
    if (gameState.calls[p.peerId]) return;
    if (myId > p.peerId) return;
    try {
      registerCall(gameState.peer.call(p.peerId, gameState.localStream), p.peerId);
    } catch (err) {
      console.error('Failed to start call with', p.peerId, err);
    }
  });
}

// Default state: one tile showing your own camera (preview, no call yet)
async function ensureSelfPreview() {
  if (!gameState.peer) return;
  try {
    gameState.localStream = await getLocalStream();
  } catch (err) {
    console.error('Camera preview unavailable:', err);
    gameState.localStreamPromise = null;
    refreshVideoGrid();
    return;
  }
  upsertVideoTile(SELF_TILE_ID, 'You');
  setVideoTileStream(SELF_TILE_ID, gameState.localStream);
}

async function beginCallSession() {
  if (gameState.inCall && gameState.localStream) {
    // Already in a call - pick up any new participants
    upsertVideoTile(SELF_TILE_ID, 'You');
    setVideoTileStream(SELF_TILE_ID, gameState.localStream);
    initiateMeshCalls();
    updateCallStatus();
    return;
  }
  gameState.inCall = true;
  refreshCallButtons();
  setCallStatus('Starting call…');
  try {
    gameState.localStream = await getLocalStream();
  } catch (err) {
    console.error('Error getting local stream:', err);
    gameState.localStreamPromise = null;
    leaveCall();
    setCallStatus('Error: Could not access camera');
    alert('Could not access camera/microphone. Please ensure permissions are granted.');
    return;
  }
  upsertVideoTile(SELF_TILE_ID, 'You');
  setVideoTileStream(SELF_TILE_ID, gameState.localStream);
  syncCallMembership();
}

// Leave the call for yourself only (does not end it for others)
function leaveCall() {
  const calls = Object.values(gameState.calls || {});
  gameState.calls = {};
  gameState.inCall = false;
  calls.forEach(c => { try { c.close(); } catch (e) {} });
  removeCallMember(gameState.myPeerId);
  // Drop every remote tile - other players' call legs close on their side
  eachVideoGrid(grid => {
    grid.querySelectorAll('.video-tile').forEach(tile => {
      if (tile.dataset.peer !== SELF_TILE_ID) tile.remove();
    });
  });
  refreshVideoGrid();
  refreshCallButtons();
  updateCallStatus();
  setCallStatus(gameState.localStream ? 'Camera on - press Start Call' : 'Not connected');
  if (gameState.isHost) {
    broadcastCallState();
  } else if (gameState.conn && gameState.conn.open) {
    gameState.conn.send({ type: 'LEAVE_CALL' });
  }
}

async function handleIncomingCall(call) {
  const peerId = call.peer;
  console.log('Incoming video call from:', peerId);
  // Only accept mesh legs from players who are actually in the call
  const isMember = getCallPeers().some(m => m.peerId === peerId);
  if (!gameState.inCall || !isMember || gameState.calls[peerId]) {
    try { call.close(); } catch (e) {}
    return;
  }
  try {
    gameState.localStream = await getLocalStream();
  } catch (err) {
    console.error('Error getting local stream:', err);
    gameState.localStreamPromise = null;
    try { call.close(); } catch (e) {}
    return;
  }
  if (gameState.calls[peerId]) {
    try { call.close(); } catch (e) {}
    return;
  }
  upsertVideoTile(SELF_TILE_ID, 'You');
  setVideoTileStream(SELF_TILE_ID, gameState.localStream);
  registerCall(call, peerId);
  call.answer(gameState.localStream);
  initiateMeshCalls(); // pick up any missing outbound legs (e.g. joined mid-call)
  updateCallStatus();
}

// ----- Button wiring (classes are shared across mobile + desktop panels) -----

// Start Call / Join Call - opt-in: guests ask the host, host joins directly
function requestJoinCall() {
  if (!gameState.peer || !gameState.myPeerId) {
    setCallStatus('Not connected to opponent');
    return;
  }
  if (gameState.isHost) {
    addCallMember(gameState.myPeerId, selfCallName());
    broadcastCallState();
  } else {
    if (!gameState.conn || !gameState.conn.open) {
      setCallStatus('Not connected to host');
      return;
    }
    // Optimistically join locally; host confirms via CALL_STATE
    addCallMember(gameState.myPeerId, selfCallName());
    gameState.conn.send({ type: 'JOIN_CALL' });
  }
  beginCallSession();
}

document.querySelectorAll('.js-video-start').forEach(btn => {
  btn.addEventListener('click', requestJoinCall);
});

document.querySelectorAll('.js-video-end').forEach(btn => {
  btn.addEventListener('click', leaveCall);
});

document.querySelectorAll('.minimize-video-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const mobileMenu = document.getElementById('mobileMenu');
    if (mobileMenu) {
      mobileMenu.classList.toggle('minimized');
      btn.textContent = mobileMenu.classList.contains('minimized') ? '+' : '−';
    }
  });
});

document.querySelectorAll('.expand-video-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const panel = btn.closest('.sidebar-panel--video');
    if (!panel) return;
    const expanded = panel.classList.toggle('video-expanded');
    btn.textContent = expanded ? '✕' : '⤢';
    btn.title = expanded ? 'Collapse video call' : 'Expand video call';
  });
});

refreshCallButtons();

// End turn button
if (endTurnBtn) {
  endTurnBtn.addEventListener('click', () => {
    // Placeholder for end turn logic
    gameState.currentPlayerIndex = (gameState.currentPlayerIndex + 1) % gameState.players.length;
    updatePlayersList();
    updatePlayerMoney();
  });
}

// ===== DEBUG/TELEPORT COMMANDS =====
// Console commands to instantly teleport to casino squares
window.teleportToVenetian = () => {
  if (!gameState.gameStarted) return console.log('Game not started');
  const newPosition = 13; // Venetian position
  
  console.log('🎰 Teleporting to Venetian (Position 13) - Minigame: Baccarat');
  
  movePlayerToken(gameState.currentPlayerIndex, newPosition);
  handleLanding(gameState.players[gameState.currentPlayerIndex], newPosition);
  console.log(`Teleported ${gameState.players[gameState.currentPlayerIndex].name} to Venetian`);
};

window.teleportToBellagio = () => {
  if (!gameState.gameStarted) return console.log('Game not started');
  const newPosition = 15; // Bellagio position
  
  console.log('🎰 Teleporting to Bellagio (Position 15) - Minigame: Blackjack');
  
  movePlayerToken(gameState.currentPlayerIndex, newPosition);
  handleLanding(gameState.players[gameState.currentPlayerIndex], newPosition);
  console.log(`Teleported ${gameState.players[gameState.currentPlayerIndex].name} to Bellagio`);
};

window.sendPlayerToJail = () => {
  if (!gameState.gameStarted) return console.log('Game not started');

  // Find the first AI player
  const aiPlayer = gameState.players.find(p => p.isAI);
  if (!aiPlayer) return console.log('No fake player found');

  console.log(`Sending ${aiPlayer.name} to jail`);
  const aiIndex = gameState.players.indexOf(aiPlayer);

  console.log(`🚔 Sending ${aiPlayer.name} to Jail (position 10)`);

  // Set current player to the AI
  gameState.currentPlayerIndex = aiIndex;
  
  // Teleport directly to jail
  movePlayerToken(aiIndex, 10);
  aiPlayer.position = 10;
  aiPlayer.isInJail = true;
  aiPlayer.jailTurns = 0;
  switchAnimation(aiIndex, 'idle');
  console.log(`${aiPlayer.name} is now in Jail`);
  showJailUI('Go directly to Jail!', () => {
    endTurn();
  });
};

window.teleportToSantaFe = () => {
  if (!gameState.gameStarted) return console.log('Game not started');
  const newPosition = 18; // Santa Fe Hotel and Casino position
  
  console.log('🎰 Teleporting to Santa Fe Hotel and Casino (Position 18) - Minigame: Poker');
  
  movePlayerToken(gameState.currentPlayerIndex, newPosition);
  handleLanding(gameState.players[gameState.currentPlayerIndex], newPosition);
  console.log(`Teleported ${gameState.players[gameState.currentPlayerIndex].name} to Santa Fe Hotel and Casino`);
};

window.teleportToHardRock = () => {
  if (!gameState.gameStarted) return console.log('Game not started');
  const newPosition = 21; // Hard Rock Hotel position
  
  console.log('🎰 Teleporting to Hard Rock Hotel (Position 21) - Minigame: Roulette');
  
  movePlayerToken(gameState.currentPlayerIndex, newPosition);
  handleLanding(gameState.players[gameState.currentPlayerIndex], newPosition);
  console.log(`Teleported ${gameState.players[gameState.currentPlayerIndex].name} to Hard Rock Hotel`);
};

window.teleportToCaesars = () => {
  if (!gameState.gameStarted) return console.log('Game not started');
  const newPosition = 29; // Caesars Palace position

  console.log('🎰 Teleporting to Caesars Palace (Position 29) - Minigame: Poker');

  movePlayerToken(gameState.currentPlayerIndex, newPosition);
  handleLanding(gameState.players[gameState.currentPlayerIndex], newPosition);
  console.log(`Teleported ${gameState.players[gameState.currentPlayerIndex].name} to Caesars Palace`);
};

window.teleportToWynn = () => {
  if (!gameState.gameStarted) return console.log('Game not started');
  const newPosition = 35; // Wynn Las Vegas position

  console.log('🎰 Teleporting to Wynn Las Vegas (Position 35) - Minigame: Craps');

  movePlayerToken(gameState.currentPlayerIndex, newPosition);
  handleLanding(gameState.players[gameState.currentPlayerIndex], newPosition);
  console.log(`Teleported ${gameState.players[gameState.currentPlayerIndex].name} to Wynn Las Vegas`);
};

window.teleportToCosmopolitan = () => {
  if (!gameState.gameStarted) return console.log('Game not started');
  const newPosition = 36; // The Cosmopolitan position

  console.log('🎰 Teleporting to The Cosmopolitan (Position 36) - Minigame: Slots');

  movePlayerToken(gameState.currentPlayerIndex, newPosition);
  handleLanding(gameState.players[gameState.currentPlayerIndex], newPosition);
  console.log(`Teleported ${gameState.players[gameState.currentPlayerIndex].name} to The Cosmopolitan`);
};

// General teleport function to any position
// TODO: REMOVE BEFORE PUSH - Temporarily blocking Baccarat property
window.teleportTo = (position) => {
  if (!gameState.gameStarted) return console.log('Game not started');
  
  const newPosition = position % 40;
  
  const tile = boardConfig.find(t => t.position === newPosition);
  const minigameInfo = tile && tile.isCasino ? `- Minigame: ${tile.casinoGame}${tile.disableCasino ? ' (DISABLED)' : ''}` : '- Regular property';
  
  console.log(`🎰 Teleporting to ${tile ? tile.name : 'Position ' + newPosition} (Position ${newPosition}) ${minigameInfo}`);
  
  movePlayerToken(gameState.currentPlayerIndex, newPosition);
  handleLanding(gameState.players[gameState.currentPlayerIndex], newPosition);
  console.log(`Teleported ${gameState.players[gameState.currentPlayerIndex].name} to position ${newPosition}`);
};

// ===== HELPER FUNCTIONS =====

function getTokenModel(token) {
  const modelMap = {
    'Bentley': 'Models/2025_bentley_continental_gt_speed/scene.gltf',
    'Helicopter': 'Models/Helicopter/helicopter.glb',
    'TopHat': 'Models/TopHat/tophat.glb',
    'Shoe': 'Models/Shoe/shoe.glb',
    'Cheeseburger': 'Models/Cheeseburger/cheeseburger.glb',
    'CoffeeCup': 'Models/CoffeeCup/coffee.gltf',
    'Football': 'Models/Football/football.glb',
    'WhiteGirlIdle': 'Models/WhiteGirlIdle/Standing Idle.fbx'
  };
  return modelMap[token] || null;
}

// ===== VERSION CHECK FOR AUTO-RELOAD (FAKE GAMES) =====
let versionCheckInterval = null;

async function checkForUpdates() {
  // Only auto-reload while actually playing a fake game - never in the
  // lobby, joined-lobby, or after the game ended, so players aren't dumped
  // back to the top of index.html mid-join.
  if (!gameState.isFakeGame || !gameState.gameStarted || window.gameOverShown) return;

  // Reload at most once per target version to avoid reload loops when
  // script.js is served stale from cache
  try {
    // Fetch version from server (will fail with 404 if version.json doesn't exist yet)
    const response = await fetch('version.json?' + Date.now());
    if (response.ok) {
      const serverVersion = await response.text();
      // version.json contains a quoted JSON string like "1.0.5" - trim()
      // alone leaves the quotes on, which made every check look like a
      // version mismatch and reload-loop players mid-game.
      let cleanServerVersion = serverVersion.trim();
      try {
        cleanServerVersion = JSON.parse(cleanServerVersion);
      } catch (e) {
        cleanServerVersion = cleanServerVersion.replace(/^"+|"+$/g, '');
      }
      if (cleanServerVersion && cleanServerVersion !== GAME_VERSION) {
        if (sessionStorage.getItem('lastVersionReload') === cleanServerVersion) return;
        sessionStorage.setItem('lastVersionReload', cleanServerVersion);
        console.log(`🔄 Version update detected: ${GAME_VERSION} -> ${cleanServerVersion}. Reloading...`);
        location.reload();
      }
    }
  } catch (e) {
    // version.json doesn't exist yet or fetch failed - silent fail
    console.log('Version check: version.json not found or fetch failed');
  }
}

function startVersionCheck() {
  // Check for updates every 30 seconds
  if (versionCheckInterval) clearInterval(versionCheckInterval);
  versionCheckInterval = setInterval(checkForUpdates, 30000);
}

// ===== INITIALIZE =====

// Start version check for auto-reload in fake games
startVersionCheck();
