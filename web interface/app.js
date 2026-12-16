// MQTT connection and message handling

let client = null;

// The ESP32 publishes every 5 seconds; use a few intervals to detect silence.
const DEVICE_TIMEOUT_MS = 15000;
const MAX_LOG_ENTRIES = 200;
const STUDENT_ID_COOKIE = 'terpmailUsername';
const STUDENT_ID_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

let lastDeviceMsg = 0;
let deviceOnline = false;
let watchdogTimer = null;
let laserOffTimer = null;
let displayedAzimuth = 0;
let displayedAltitude = 0;

let running = false;

const STEPS_PER_REVOLUTION = 2048;

function getConfig() {
  return {
    broker:    document.getElementById('broker').value.trim(),
    port:      document.getElementById('port').value.trim(),
    username:  document.getElementById('username').value.trim(),
    password:  document.getElementById('password').value.trim(),
    studentId: document.getElementById('studentId').value.trim(),
  };
}

function readCookie(name) {
  const prefix = `${encodeURIComponent(name)}=`;
  const cookie = document.cookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  if (!cookie) return '';

  try {
    return decodeURIComponent(cookie.slice(prefix.length));
  } catch (error) {
    if (error instanceof URIError) return '';
    throw error;
  }
}

function saveStudentIdCookie(studentId) {
  document.cookie =
    `${encodeURIComponent(STUDENT_ID_COOKIE)}=${encodeURIComponent(studentId)}; ` +
    `Max-Age=${STUDENT_ID_COOKIE_MAX_AGE}; Path=/; SameSite=Lax`;
}

function doConnect() {
  const cfg = getConfig();
  if (!cfg.broker || !cfg.username || !cfg.password || !cfg.studentId) {
    return logSys('Please fill in all connection fields.');
  }

  saveStudentIdCookie(cfg.studentId);
  const url = `wss://${cfg.broker}:${cfg.port}/mqtt`;

  logSys(`Connecting to ${url}...`);

  client = mqtt.connect(url, {
    username: cfg.username,
    password: cfg.password,
    clientId: `web_${cfg.studentId}_${Math.random().toString(16).slice(2, 8)}`,
    protocolVersion: 4,
    clean: true,
    reconnectPeriod: 5000,
  });

  client.on('connect', () => {
    logSys('Connected to broker.');
    setStatus(true, cfg.studentId);
    setControls(true);
    startWatchdog();

    const topicSensor = `enme441/${cfg.studentId}/sensor`;
    const topicStatus = `enme441/${cfg.studentId}/status`;

    client.subscribe([topicSensor, topicStatus], (err) => {
      if (err) {
        logSys('Subscribe error: ' + err.message);
      } else {
        logSys(`Subscribed to ${topicSensor} and ${topicStatus}`);
      }
    });
  });

  client.on('message', (topic, message) => {
    const payload = message.toString();
    logMsg(topic, payload);

    lastDeviceMsg = Date.now();
    if (!topic.endsWith('/status')) setDevice(true);

    if (topic.endsWith('/sensor')) {
      try {
        const data = JSON.parse(payload);
        if (Array.isArray(data.targets)) {
          if (!data.target_origin ||
              typeof data.target_origin.r !== 'number' ||
              typeof data.target_origin.theta !== 'number') {
            logSys('Received an invalid target list.');
          } else {
            window.setTargets?.(data.targets, data.target_origin);
            logSys(`Loaded ${data.targets.length} target markers.`);
          }
          return;
        }

        updateSensor('uptime', data.uptime);
        if (typeof data.hacking_mode === 'boolean') {
          setHackingModeVisual(data.hacking_mode);
        }
        if (typeof data.run_active === 'boolean') {
          window.setRunView?.(data.run_active);
        }
        if (typeof data.pending_message === 'string') {
          const targetMatch = data.pending_message.match(/^\d+\/\d+ (?:aiming|firing) at (.+)$/);
          window.setLaserTarget?.(targetMatch?.[1] ?? null);
        }

        let hasPositionUpdate = false;
        if (typeof data.az === 'number' && Number.isFinite(data.az)) {
          displayedAzimuth = data.az;
          hasPositionUpdate = true;
        }
        if (typeof data.alt === 'number' && Number.isFinite(data.alt)) {
          displayedAltitude = data.alt;
          hasPositionUpdate = true;
        }
        if (typeof data.az_enc === 'number' && Number.isFinite(data.az_enc)) {
          updateEncoderReading('az', data.az_enc);
        }
        if (typeof data.alt_enc === 'number' && Number.isFinite(data.alt_enc)) {
          updateEncoderReading('alt', data.alt_enc);
        }
        if (typeof data.firing === 'boolean' || typeof data.laser === 'boolean') {
          const firing = data.firing === true || data.laser === true;
          setLaserVisual(firing);
          window.setFiringAnimation?.(firing);
        }
        if (hasPositionUpdate) {
          window.setModelPosition(displayedAzimuth, displayedAltitude);
        }

        for (const [key, value] of Object.entries(data)) {
          if (key !== 'sensor_1' && key !== 'sensor_2' && key !== 'uptime' &&
              key !== 'az_enc' && key !== 'alt_enc') {
            updateSensor(key, value);
          }
        }
      } catch (e) {
        updateSensor('sensor_1', payload);
      }
    }

    if (topic.endsWith('/status')) {
      updateSensor('status', payload);
      setDevice(!/offline/i.test(payload));
    }
  });

  client.on('error', (err) => {
    logSys('Connection error: ' + err.message);
    setStatus(false);
  });

  client.on('close', () => {
    logSys('Connection closed.');
    setStatus(false);
    setControls(false);
    stopWatchdog();
  });

  client.on('reconnect', () => {
    logSys('Attempting to reconnect...');
  });
}

function doDisconnect() {
  if (client) {
    client.end(true);
    client = null;
    logSys('Disconnected.');
    setStatus(false);
    setControls(false);
    stopWatchdog();
  }
}

function sendCmd(cmd) {
  const cfg = getConfig();
  const topic = `enme441/${cfg.studentId}/commands`;
  const payload = JSON.stringify({ cmd: cmd });
  client.publish(topic, payload);
  updateLaserVisual(cmd);
  logSys(`Sent to ${topic}: ${payload}`);
}

// Automatic targeting run: aims at and fires on every turret and globe in
// positions.json.  Confirms first, since it fires the laser on its own.
function handleRun() {
  if (!confirm('Start the automatic targeting run? The turret will aim and fire at every target. STOP cancels it.')) return;
  sendCmd('RUN');
  running = true;
}

function sendCmdWithArgs(cmd) {
  const cfg = getConfig();
  const topic = `enme441/${cfg.studentId}/commands`;
  const payload = JSON.stringify(cmd);
  client.publish(topic, payload);
  updateLaserVisual(cmd);
  logSys(`Sent to ${topic}: ${payload}`);
}

function updateLaserVisual(command) {
  const commandName = typeof command === 'string' ? command : command?.cmd;
  if (commandName === 'FIRE') {
    const seconds = typeof command === 'object' && command !== null ? command.seconds : null;
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
      setLaserVisual(true, seconds);
    } else {
      setLaserVisual(false);
    }
  } else if (commandName === 'LASER_ON') {
    setLaserVisual(true);
  } else if (commandName === 'LASER_OFF' || commandName === 'STOP') {
    setLaserVisual(false);
    running = false;
  }
}

function setLaserVisual(visible, durationSeconds = null) {
  if (laserOffTimer !== null) {
    clearTimeout(laserOffTimer);
    laserOffTimer = null;
  }

  const laserIsOn = Boolean(visible);

  window.setLaserVisible(visible);
  const toggle = document.getElementById('calibrationLaserToggle');
  toggle.classList.toggle('is-on', laserIsOn);
  toggle.classList.toggle('is-off', !laserIsOn);
  toggle.setAttribute('aria-pressed', String(laserIsOn));
  toggle.setAttribute(
    'aria-label',
    laserIsOn ? 'Turn calibration laser off' : 'Turn calibration laser on continuously',
  );
  toggle.textContent = laserIsOn ? 'ON' : 'OFF';

  const fireButton = document.getElementById('btnFire');
  fireButton.classList.toggle('firing', laserIsOn);
  fireButton.classList.toggle('not-firing', !laserIsOn);
  fireButton.setAttribute('aria-pressed', String(laserIsOn));
  fireButton.setAttribute('aria-label', laserIsOn ? 'Stop firing' : 'Fire for 5 seconds');

  const runButton = document.getElementById('btnRun');
  runButton.classList.toggle('running', running);
  runButton.textContent = running ? 'RUNNING' : 'RUN';

  if (visible && durationSeconds !== null) {
    laserOffTimer = setTimeout(() => {
      laserOffTimer = null;
      setLaserVisual(false);
    }, durationSeconds * 1000);
  }
}

function handleAzimuthJog(degrees) {
  applyPositionCommand(
    { cmd: 'JOG', axis: 'az', deg: degrees },
    () => { displayedAzimuth = normalizeAngle(displayedAzimuth + degrees); },
  );
}

function handleAltitudeJog(degrees) {
  applyPositionCommand(
    { cmd: 'JOG', axis: 'alt', deg: degrees },
    () => { displayedAltitude = normalizeAngle(displayedAltitude + degrees); },
  );
}

function handleGoto() {
  const azimuthInput = document.getElementById('azimuth').value.trim();
  const altitudeInput = document.getElementById('altitude').value.trim();
  const azimuth = Number(azimuthInput);
  const altitude = Number(altitudeInput);
  if (!azimuthInput || !altitudeInput || !Number.isFinite(azimuth) || !Number.isFinite(altitude)) {
    logSys('Please enter valid azimuth and altitude values.');
    return;
  }

  applyPositionCommand(
    { cmd: 'GOTO', az: azimuth, alt: altitude },
    () => {
      displayedAzimuth = normalizeAngle(azimuth);
      displayedAltitude = normalizeAngle(altitude);
    },
  );
}

function handleZero() {
  applyPositionCommand(
    { cmd: 'GOTO', az: 0, alt: 0 },
    () => {
      displayedAzimuth = 0;
      displayedAltitude = 0;
    },
  );
}

function handleZeroAxis(axis) {
  if (axis !== 'az' && axis !== 'alt') return;

  applyPositionCommand(
    { cmd: 'GOTO', [axis]: 0 },
    () => {
      if (axis === 'az') {
        displayedAzimuth = 0;
      } else {
        displayedAltitude = 0;
      }
    },
  );
}

function zeroAzOffset() {
  if (!client) return logSys('Connect to the broker before zeroing the azimuth offset.');
  sendCmdWithArgs({ cmd: 'ZERO_AZ_OFFSET' });
}

function zeroAltOffset() {
  if (!client) return logSys('Connect to the broker before zeroing the altitude offset.');
  sendCmdWithArgs({ cmd: 'ZERO_ALT_OFFSET' });
}

function toggleCalibrationLaser() {
  if (!client || !deviceOnline) {
    return logSys('Connect to the ESP32 before using the calibration laser controls.');
  }
  const laserIsOn = document.getElementById('calibrationLaserToggle')
    .getAttribute('aria-pressed') === 'true';
  sendCmd(laserIsOn ? 'LASER_OFF' : 'LASER_ON');
}

function toggleHackingMode() {
  if (!client || !deviceOnline) {
    return logSys('Connect to the ESP32 before changing hacking mode.');
  }

  const enabled = document.getElementById('hackingModeToggle')
    .getAttribute('aria-pressed') !== 'true';
  sendCmd(enabled ? 'HACKING_ON' : 'HACKING_OFF');
  setHackingModeVisual(enabled);
}

function setHackingModeVisual(enabled) {
  const toggle = document.getElementById('hackingModeToggle');
  if (!toggle) return;

  toggle.classList.toggle('is-on', enabled);
  toggle.classList.toggle('is-off', !enabled);
  toggle.setAttribute('aria-pressed', String(enabled));
  toggle.setAttribute('aria-label', `Turn hacking mode ${enabled ? 'off' : 'on'}`);
  toggle.textContent = enabled ? 'ON' : 'OFF';
}

function handleCalibrationJog(axis, degrees) {
  if (!deviceOnline) {
    return logSys('Connect to the ESP32 before using calibration movement controls.');
  }
  if (axis === 'az') {
    handleAzimuthJog(degrees);
  } else if (axis === 'alt') {
    handleAltitudeJog(degrees);
  }
}

function applyPositionCommand(command, updateLocalPosition) {
  if (deviceOnline) {
    sendCmdWithArgs(command);
    return;
  }

  updateLocalPosition();
  window.setModelPosition(displayedAzimuth, displayedAltitude);
}

function handlePointAt() {
  const r = Number(document.getElementById('r').value);
  const theta_e = Number(document.getElementById('theta_e').value);
  const z = Number(document.getElementById('z').value);
  sendCmdWithArgs({ cmd: 'POINT_AT', r, theta_e, z });
  return;
}

function normalizeAngle(degrees) {
  return ((degrees % 360) + 360) % 360;
}

function sendCustom() {
  const cfg = getConfig();
  const input = document.getElementById('customCmd').value.trim();
  if (!input) return;
  const topic = `enme441/${cfg.studentId}/commands`;
  let command = null;
  try {
    command = JSON.parse(input);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  client.publish(topic, input);
  updateLaserVisual(command);
  logSys(`Sent to ${topic}: ${input}`);
  document.getElementById('customCmd').value = '';
}

function setStatus(online, studentId = '') {
  const badge = document.getElementById('statusBadge');
  const text = document.getElementById('statusText');
  const loggedInAs = document.getElementById('loggedInAs');
  badge.className = online ? 'status online' : 'status offline';
  text.textContent = online ? 'Connected' : 'Disconnected';
  loggedInAs.hidden = !online;
  loggedInAs.textContent = online ? `Logged in as ${studentId}` : '';
  document.getElementById('btnConnect').disabled = online;
  document.getElementById('btnDisconnect').disabled = !online;
}

function setDevice(online) {
  const badge = document.getElementById('deviceBadge');
  if (online === deviceOnline && badge.className !== 'status unknown') return;
  deviceOnline = online;
  badge.className = online ? 'status online' : 'status offline';
  document.getElementById('deviceText').textContent = online ? 'Online' : 'Offline';
  if (!online) {
    updateEncoderReading('az', null);
    updateEncoderReading('alt', null);
    setLaserVisual(false);
    window.setFiringAnimation?.(false);
    window.setRunView?.(false);
    window.setLaserTarget?.(null);
    logSys('ESP32 is offline.');
  }
}

function setDeviceUnknown() {
  deviceOnline = false;
  document.getElementById('deviceBadge').className = 'status unknown';
  document.getElementById('deviceText').textContent = 'Unknown';
  updateEncoderReading('az', null);
  updateEncoderReading('alt', null);
  setLaserVisual(false);
  window.setFiringAnimation?.(false);
}

function startWatchdog() {
  stopWatchdog();
  lastDeviceMsg = Date.now();
  watchdogTimer = setInterval(() => {
    if (deviceOnline && Date.now() - lastDeviceMsg > DEVICE_TIMEOUT_MS) {
      setDevice(false);
      updateSensor('status', `no data for ${Math.round(DEVICE_TIMEOUT_MS / 1000)}s`);
    }
  }, 1000);
}

function stopWatchdog() {
  if (watchdogTimer) clearInterval(watchdogTimer);
  watchdogTimer = null;
  setDeviceUnknown();
}

function setControls(enabled) {
  document.getElementById('btnSendCustom').disabled = !enabled;
  const hackingToggle = document.getElementById('hackingModeToggle');
  if (hackingToggle) hackingToggle.disabled = !enabled;
}

function updateSensor(key, value) {
  let el = document.getElementById(`val-${key}`);
  if (!el) {
    const grid = document.getElementById('sensorGrid');
    const card = document.createElement('div');
    card.className = 'sensor-card';
    card.innerHTML = `
      <div class="sensor-label">${key}</div>
      <div class="sensor-value" id="val-${key}">—</div>
    `;
    grid.appendChild(card);
    el = document.getElementById(`val-${key}`);
  }
  el.textContent = value;
  el.classList.remove('no-data');
}

function updateEncoderReading(axis, value) {
  const el = document.getElementById(`${axis}-encoder-reading`);
  const hasReading = Number.isFinite(value);
  el.textContent = hasReading ? `${value.toFixed(2)}°` : '—';
  el.classList.toggle('no-data', !hasReading);
}

function logMsg(topic, payload) {
  const log = document.getElementById('log');
  const ts = new Date().toLocaleTimeString();
  appendLogEntry(
    log,
    `<div><span class="ts">${ts}</span>  <span class="topic">${topic}</span>  ${escapeHtml(payload)}</div>`,
  );
}

function logSys(text) {
  const log = document.getElementById('log');
  const ts = new Date().toLocaleTimeString();
  appendLogEntry(
    log,
    `<div><span class="ts">${ts}</span>  <span class="sys">${escapeHtml(text)}</span></div>`,
  );
}

function appendLogEntry(log, html) {
  log.insertAdjacentHTML('beforeend', html);
  while (log.childElementCount > MAX_LOG_ENTRIES) {
    log.firstElementChild.remove();
  }
  log.scrollTop = log.scrollHeight;
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

document.getElementById('customCmd').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !document.getElementById('btnSendCustom').disabled) {
    sendCustom();
  }
});

document.getElementById('btnFire').addEventListener('pointerdown', () => {
  window.playFireAnimation?.();   // never block FIRE if the 3D view failed
  sendCmdWithArgs({ cmd: 'FIRE', seconds: 5 });
});

document.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || e.altKey || e.ctrlKey || e.metaKey) return;

  e.preventDefault();
  if (e.repeat) return;

  const active = document.activeElement;
  const noControlFocused =
    active === document.body ||
    active === document.documentElement;

  if (!noControlFocused) return;

  document.getElementById('btnFire').classList.add('key-active');
  window.playFireAnimation?.();   // never block FIRE if the 3D view failed
  sendCmdWithArgs({ cmd: 'FIRE', seconds: 5 });
});

document.addEventListener('keyup', (e) => {
  if (e.code === 'Space') {
    document.getElementById('btnFire').classList.remove('key-active');
  }
});

window.addEventListener('blur', () => {
  document.getElementById('btnFire').classList.remove('key-active');
});

Object.assign(window, {
  doConnect,
  doDisconnect,
  sendCmd,
  sendCmdWithArgs,
  handleAzimuthJog,
  handleAltitudeJog,
  handleGoto,
  handlePointAt,
  handleZero,
  handleZeroAxis,
  handleRun,
  zeroAzOffset,
  zeroAltOffset,
  toggleCalibrationLaser,
  toggleHackingMode,
  handleCalibrationJog,
  sendCustom,
});

const rememberedStudentId = readCookie(STUDENT_ID_COOKIE);
if (rememberedStudentId) {
  document.getElementById('studentId').value = rememberedStudentId;
  doConnect();
}
