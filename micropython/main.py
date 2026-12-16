# =============================================================================
# ENME 441 - Team Daniel! Turret Code
#
# Team: Haroon Amanullah, Michael Hannah, Ayden Leith, Daniel Gregory
#
# Code template
#
# Two rules:
#   - _on_message() runs inside check_msg().  No handler may await, sleep, or
#     do network I/O.  Set an attribute or create a task.
#   - Nothing here may call time.sleep().
# =============================================================================

import asyncio
import json
import math
import time

from machine import Pin, I2C, ADC
from umqtt.simple import MQTTClient

import config
import wifi
from shifter import Shifter
from lab8 import Stepper

# Magnetic Encoders
i2c = I2C(0, scl=Pin(9), sda=Pin(8), freq=400000)
AS5600_ADDR = 0x36
MT6701_ADDR = 0x06

az_adc = ADC(Pin(3)); az_adc.atten(ADC.ATTN_11DB)

# Raw encoder angles measured when each axis points at its calibrated zero.
# Replace these with the readings taken when the turret is facing forward.
AZ_ENCODER_ZERO_RAW = 170
ALT_ENCODER_ZERO_RAW = 171
az_offset = AZ_ENCODER_ZERO_RAW
alt_offset = ALT_ENCODER_ZERO_RAW

MQTT_KEEPALIVE_SECONDS = 30
MQTT_PING_INTERVAL_TICKS = 100

def _wrap180(deg):
    return ((deg + 180) % 360) - 180

def _read_alt_raw():
    data = i2c.readfrom_mem(AS5600_ADDR, 0x0E, 2)
    raw_angle = ((((data[0] << 8) | data[1]) & 0x0FFF) / 4096.0) * 360.0
    return raw_angle

def _read_az_raw():
    v = sum(az_adc.read_uv() for _ in range(16)) / 16 / 1e6
    return v / 3.3 * 360.0
    
# The calibrated offsets make both encoder angles usable at startup. ZERO
# commands can still reset an encoder's reference to its current position.
az_enc_ready = True
alt_enc_ready = True

def zero_az_offset():
    global az_offset, az_enc_ready
    az_offset = _read_az_raw()
    az_enc_ready = True

def zero_alt_offset():
    global alt_offset, alt_enc_ready
    alt_offset = _read_alt_raw()
    alt_enc_ready = True

def get_az_angle():
    return AZ_ENC_SIGN * _wrap180(_read_az_raw() - az_offset)

def get_alt_angle():
    return ALT_ENC_SIGN * _wrap180(_read_alt_raw() - alt_offset)

LASER_PIN = 20
LASER_HEIGHT_CM = 4.5
FIRE_SECONDS = 5
FIRE_HZ = 10

# --- Closed-loop correction (GOTO and POINT_AT) ------------------------------
# After each move, read the encoders and step out any error, up to
# CORRECT_TRIES times.  The *_ENC_SIGN values flip the encoder readings
# (web page included) into the motor's direction.  CALIBRATE on the turret:
# press ZERO, jog an axis, and watch the web page.  'az_enc' must follow 'az'
# and 'alt_enc' must follow 'alt'; if one moves the opposite way, flip its
# sign.  (JOG flips alt, so compare the numbers, not the button direction.)
CLOSED_LOOP = True
AZ_ENC_SIGN = -1       # MT6701 counts up turning left; motor +az is right
ALT_ENC_SIGN = 1
AZ_TOL_DEG = 0.7        # analog MT6701 reads to ~0.5-1 deg
ALT_TOL_DEG = 0.2       # AS5600 resolves ~0.09 deg
CORRECT_TRIES = 3
SETTLE_MS = 100         # let the shaft settle before reading the encoder

PUBLISH_MS = 1000       # time between publish events

class Turret:
    """Two axes and a laser"""

    def __init__(self, az, alt, theta_u, laser_pin=LASER_PIN):
        self.az = az
        self.alt = alt
        self.laser = Pin(laser_pin, Pin.OUT)
        self.laser.value(0)
        self.theta_u = theta_u

        self.firing = False
        self.run_active = False
        self.hacking_mode = False
        self.active_team = ""
        self.message = ''
        self._tasks = []              # moves and shots in flight, for STOP
        self.notify = None              # set by Comms; call to push telemetry
        self.publish_targets = None

    # --- laser ---------------------------------------------------------------

    def spawn(self, coro):
        self._tasks = [t for t in self._tasks if not t.done()]
        task = asyncio.create_task(coro)
        self._tasks.append(task)
        return task

    def _axes(self, axis):
        if axis == 'az': return (self.az,)
        if axis == 'alt': return (self.alt,)
        if axis is None: return (self.az, self.alt)
        return ()
    
    def laser_on(self):
        self.laser.value(1)

    def laser_off(self):
        self.laser.value(0)

    def set_hacking_mode(self, enabled):
        """Store the requested mode; mode behavior is intentionally unimplemented."""
        self.hacking_mode = bool(enabled)

        if not self.hacking_mode:
            self.active_team = ""
    
    async def fire(self, seconds=None):
        seconds = FIRE_SECONDS if seconds is None else float(seconds)
        half_ms = 500 // FIRE_HZ
        cycles = int(seconds * FIRE_HZ)
        self.firing = True
        try:
            if self.notify:
                self.notify()
            for _ in range(cycles):
                self.laser_on(); await asyncio.sleep_ms(half_ms)
                self.laser_off(); await asyncio.sleep_ms(half_ms)
        finally:
            self.laser_off()
            self.firing = False
            if self.notify:
                self.notify()

    # --- motion --------------------------------------------------------------

    async def goto(self, az=None, alt=None):
        """Absolute move.  Both axes must arrive together."""
        az = self.az.angle if az is None else float(az)
        alt = self.alt.angle if alt is None else float(alt)
        await Stepper.go_together((self.az, az), (self.alt, alt))
        await self._correct(az, alt)

    def _enc_motor_deg(self, axis):
        """Encoder angle in the motor's frame (-180..180), or None if unusable."""
        try:
            if axis == 'az':
                if not (az_enc_ready):
                    return None
                return get_az_angle()
            if not alt_enc_ready:
                return None
            return get_alt_angle()
        except OSError:
            return None                 # encoder didn't answer: skip this axis

    async def _correct(self, az_target, alt_target):
        """
        Closed loop: compare each encoder with its target and step out the
        error.  Also resyncs each motor's step count to the encoder, so later
        moves start from the true position.
        """
        if not CLOSED_LOOP:
            return
        axes = [[self.az, 'az', az_target, AZ_TOL_DEG, None],
                [self.alt, 'alt', alt_target, ALT_TOL_DEG, None]]
        for _ in range(CORRECT_TRIES):
            await asyncio.sleep_ms(SETTLE_MS)
            moves = []
            for ax in axes:
                m, name, target, tol, last_err = ax
                if target is None:
                    continue
                enc = self._enc_motor_deg(name)
                if enc is None:
                    ax[2] = None
                    continue
                err = _wrap180(target - enc)
                if last_err is not None and abs(err) > abs(last_err) + tol:
                    print('closed loop: %s error grew (%.2f -> %.2f deg); '
                          'check %s_ENC_SIGN' % (name, last_err, err, name.upper()))
                    ax[2] = None        # stop correcting this axis
                    continue
                ax[4] = err
                if not m._lock.locked():
                    m._position = round(enc * Stepper.STEPS_PER_REV / 360) % Stepper.STEPS_PER_REV
                if abs(err) > tol:
                    moves.append((m, err))
            if not moves:
                return
            await Stepper.move_together(*moves)

    async def jog(self, axis, deg):
        """Relative move, degrees."""
        if deg is None: return
        deg = float(deg)
        if axis == 'az':
            await self.az.rotate(deg)
        elif axis == 'alt':
            await self.alt.rotate(-deg)
        
        return

    async def step(self, axis, steps):
        if not steps or axis not in ('az', 'alt'):
            return
        steps = int(steps)
        m = self.az if axis == 'az' else self.alt
        async with m._lock:
            await m._arm(abs(steps), 1 if steps > 0 else -1)
        return

    async def zero(self, axis=None):
        """Current position becomes 0 deg for the motor AND its encoder."""
        for m in self._axes(axis):
            async with m._lock:
                m.zero()
                # Zero the encoder at the same spot, so closed-loop correction
                # and the motor agree on where 0 deg is.
                try:
                    if m is self.az:
                        zero_az_offset()
                    elif m is self.alt:
                        zero_alt_offset()
                except OSError:
                    print('zero: encoder did not answer; closed loop off for that axis')
        return

    def release(self):
        self.az.release()
        self.alt.release()

    def stop(self):
        self.laser_off()
        self.run_active = False
        for task in self._tasks:
            if not task.done():
                task.cancel()
        self._tasks = []
        self.az.abort()
        self.alt.abort()
        self.firing = False

    async def point_at(self, r, theta_e, z):
        r, theta_e, z = float(r), float(theta_e), float(z)
        d = theta_e - self.theta_u

        a = _horizontal_range(r, theta_e, self.theta_u)
        if a < 1.0: return # self target

        alpha = math.asin(
            max(-1.0, min(1.0, r*(math.sin(theta_e-self.theta_u) / a)))
        )
        beta = math.atan((z - LASER_HEIGHT_CM)/a)

        await self.goto(math.degrees(alpha), -math.degrees(beta))

    # --- state ---------------------------------------------------------------

    def telemetry(self):
        """Return a dict describing the current state."""
        telemetry = {
            'az': self.az.angle,
            'alt': self.alt.angle,
            'az_enc': get_az_angle(),
            'alt_enc': get_alt_angle(),
            'az_offset': az_offset,
            'alt_offset': alt_offset,
            'laser': bool(self.laser.value()),
            'firing': self.firing,
            'run_active': self.run_active,
            'hacking_mode': self.hacking_mode,
            'active_team': self.active_team,
            'in_progress': self.az._lock.locked() or self.alt._lock.locked() or self.firing,
            'pending_message': self.message,
            'uptime': time.ticks_ms(),
        }
        return telemetry


# =============================================================================
# AUTOMATIC TARGETING RUN  (self-contained; triggered by {"cmd": "RUN"})
# Fetches the field positions, then aims at and fires on every other turret
# and every globe, in one sweep across the field.  STOP cancels it at any time.
# =============================================================================
POSITIONS_URL = 'https://mml.umd.edu/enme441/positions.json'
MY_TEAM = '"Daniel"'        # our key in positions.json (the quotes are part of it)
TURRET_Z_CM = LASER_HEIGHT_CM   # height to hit on other turrets (no z given)
SHOOT_TURRETS = True
SHOOT_GLOBES = True
AIM_SETTLE_MS = 300         # pause after aiming, before firing

POSITIONS_FILE = 'positions.json'   # copy on the ESP32, used if the download fails

def fetch_positions():
    """
    Download positions.json and keep a copy on the board.  If the download
    fails (no internet, out of memory for a second TLS connection, no
    requests module), fall back to the copy in POSITIONS_FILE.
    """
    try:
        try:
            import requests
        except ImportError:
            import urequests as requests
        print('RUN: downloading', POSITIONS_URL)
        r = requests.get(POSITIONS_URL)
        try:
            text = r.text
        finally:
            r.close()
        data = json.loads(text)
        try:
            with open(POSITIONS_FILE, 'w') as f:
                f.write(text)
        except OSError:
            pass
        return data
    except Exception as e:
        print('RUN: download failed (%r); trying %s on the board' % (e, POSITIONS_FILE))
    with open(POSITIONS_FILE) as f:
        return json.load(f)

def _sweep_az(theta_u, theta_e):
    """Azimuth (deg) to a point on our circle; only used to order targets."""
    d = math.degrees(theta_e - theta_u) % 360
    return 90 - d / 2

def _horizontal_range(r, theta_e, theta_u):
    return math.sqrt(2*(r**2)-2*(r**2)*math.cos(theta_e-theta_u))

def _target_elevation(r, theta_e, z, theta_u):
    distance = _horizontal_range(r, theta_e, theta_u)
    return math.atan2(z - LASER_HEIGHT_CM, distance)

async def run_targets(turret):
    def say(msg):
        print('RUN:', msg)
        turret.message = msg
        if turret.notify:
            turret.notify()

    turret.run_active = True
    if turret.notify:
        turret.notify()
    try:
        if turret.publish_targets:
            turret.publish_targets([], 0, turret.theta_u)

        try:
            data = fetch_positions()
        except Exception as e:
            say('no positions: download failed and no %s on the board (%s)' % (POSITIONS_FILE, e))
            return

        turrets = data.get('turrets', {})
        me = turrets.get(MY_TEAM)
        origin_r = 0
        if me is None:
            say('team %s not in positions.json; using theta_u=%.3f' % (MY_TEAM, turret.theta_u))
            for position in turrets.values():
                origin_r = float(position['r'])
                break
        else:
            turret.theta_u = float(me['theta'])
            origin_r = float(me['r'])

        targets = []                # (label, r, theta, z, kind)
        if SHOOT_TURRETS:
            for name, p in turrets.items():
                if name != MY_TEAM:
                    targets.append((name, float(p['r']), float(p['theta']), TURRET_Z_CM, 'turret'))
        if SHOOT_GLOBES:
            below_level_globes = []
            for i, g in enumerate(data.get('globes', [])):
                label = 'globe %d' % (i + 1)
                r, theta, z = float(g['r']), float(g['theta']), float(g['z'])
                if _target_elevation(r, theta, z, turret.theta_u) < 0:
                    below_level_globes.append(label)
                else:
                    targets.append((label, r, theta, z, 'globe'))
            if below_level_globes:
                say('skipping globes below laser level: %s' % ', '.join(below_level_globes))

        # Turrets stay level and sweep left to right; globes then rise by target
        # elevation so changing range does not make their altitude order reverse.
        def order(t):
            if t[4] == 'globe':
                elevation = _target_elevation(t[1], t[2], t[3], turret.theta_u)
                return (1, elevation)
            return (0, _sweep_az(turret.theta_u, t[2]))
        targets.sort(key=order)

        if turret.publish_targets:
            markers = [
                {'label': label, 'kind': kind, 'r': r, 'theta': theta, 'z': z}
                for label, r, theta, z, kind in targets
            ]
            turret.publish_targets(markers, origin_r, turret.theta_u)

        try:
            for n, (label, r, theta, z, _kind) in enumerate(targets, 1):
                say('%d/%d aiming at %s' % (n, len(targets), label))
                await turret.point_at(r, theta, z)
                await asyncio.sleep_ms(AIM_SETTLE_MS)
                say('%d/%d firing at %s' % (n, len(targets), label))
                await turret.fire()
            say('done: %d targets' % len(targets))
            await turret.goto(0, 0)
        finally:
            turret.laser_off()
    finally:
        turret.laser_off()
        turret.run_active = False
        if turret.notify:
            turret.notify()

# =============================================================================
# END AUTOMATIC TARGETING RUN
# =============================================================================

def _get_team_name_from_id(id_name):
    """Return team name for a given MQTT ID, or None if not found."""
    try:
        with open('ids.json') as f:
            id_data = json.load(f)

        for team in id_data.get('teams', []):
            if team.get('mqtt_id') == id_name:
                team_name = team.get('team_name')
                if team_name == "":
                    return None
                return team_name
        return None
    except Exception as e:
        print('Error reading ids.json:', e)
        return None

def _get_coords_from_id(id_name):
    """Return (r, theta, z) for a team name, or None if not found."""
    try:
        with open(POSITIONS_FILE) as f:
            position_data = json.load(f)

        team_name = _get_team_name_from_id(id_name)

        if team_name is None:
            return None

        turrets = position_data.get('turrets', {})
        team = turrets.get(team_name)
        if team is None:
            return None
        r = float(team['r'])
        theta = float(team['theta'])
        z = TURRET_Z_CM
        return (r, theta, z)
    except Exception as e:
        print('Error reading positions.json:', e)
        return None

class Comms:
    """HiveMQ <-> Turret."""

    def __init__(self, turret):
        self.turret = turret
        self.client = None
        self.connected = False

        turret.notify = self.publish_telemetry
        turret.publish_targets = self.publish_targets

        self.dispatch = {
            'GOTO': lambda d: self.turret.spawn(self.turret.goto(d.get('az'), d.get('alt'))),
            'JOG': lambda d: self.turret.spawn(self.turret.jog(d.get('axis'), d.get('deg'))),
            'STEP': lambda d: self.turret.spawn(self.turret.step(d.get('axis'), d.get('steps'))),
            'ZERO': lambda d: self.turret.spawn(self.turret.zero(d.get('axis'))),
            'ZERO_AZ_OFFSET': lambda d: self.turret.spawn(self.turret.zero('az')),
            'ZERO_ALT_OFFSET': lambda d: self.turret.spawn(self.turret.zero('alt')),
            'FIRE': lambda d: self.turret.spawn(self.turret.fire(d.get('seconds'))),
            'STOP': lambda d: self.turret.stop(),
            'LASER_ON': lambda d: self.turret.laser_on(),
            'LASER_OFF': lambda d: self.turret.laser_off(),
            'HACKING_ON': lambda d: self.turret.set_hacking_mode(True),
            'HACKING_OFF': lambda d: self.turret.set_hacking_mode(False),
            'STATUS': lambda d: self.publish_telemetry(),
            'RUN': lambda d: self.turret.spawn(run_targets(self.turret)),
            'POINT_AT': lambda d: self.turret.spawn(self.turret.point_at(d.get('r'), d.get('theta_e'), d.get('z'))),
        }

    # --- connection ----------------------------------------------------------

    def connect(self):
        """TLS connect, last will, subscribe, announce."""
        self.client = MQTTClient(
            config.TERPMAIL_USERNAME, 
            config.MQTT_BROKER, 
            config.MQTT_PORT,
            config.MQTT_USER, 
            config.MQTT_PASS, 
            keepalive=MQTT_KEEPALIVE_SECONDS,
            ssl=True,
            ssl_params={'server_hostname': config.MQTT_BROKER})
        
        self.client.set_callback(self._on_message)     
        self.client.set_last_will(
            config.TOPIC_STATUS, 
            b'offline', 
            retain=True
        )

        self.client.connect()
        self.client.subscribe(config.TOPIC_COMMANDS)

        self.client.publish(
            config.TOPIC_STATUS, 
            b'online', 
            retain=True
        )

        print(f'Connected to MQTT broker, subscribed to {config.TOPIC_COMMANDS}')

        self.connected = True

    async def connect_to_others(self):
        for name in parse_names():
            print(f"Hacking into {name}'s comms...")
            hacked_comms[name] = 0
            self.client.subscribe(f'enme441/{name}/commands')
            self.client.subscribe(f'enme441/{name}/sensor')

    # --- incoming ------------------------------------------------------------

    def _on_message(self, topic, msg):
        """umqtt callback.  Runs inside check_msg(), so keep it short."""
        # print(f'Received on {topic}: {msg}')
        name = str(topic).split("/")[1]
        print(f"Message from {name}: {msg}")

        if name != config.TERPMAIL_USERNAME:
            hacked_comms[name] = hacked_comms.get(name, 0) + 1
            print(f"Messages from {name}: {hacked_comms[name]}")
            self._process_other_comms(name, msg)
            return

        try:
            data = json.loads(msg)
            handler = self.dispatch.get(data.get('cmd', ''))

            if data.get('cmd') == 'HACKING_ON':
                asyncio.create_task(self.connect_to_others())

            if handler:
                handler(data)
                self.turret.message = data.get('cmd', '')
                self.publish_telemetry()
            else:
                print(f'Unknown command: {data.get("cmd", "")}')
        except Exception as e:
            print('Error parsing message:', e)

    def _process_other_comms(self, id, data):
        """Handle commands from other teams."""
        print(f"Processing command from {id}: {data}")

        if not self.turret.hacking_mode:
            print("Hacking mode is off. Ignoring command.")
            return

        laser_requested = False
        if isinstance(data, bytes):
            try:
                data = data.decode().strip()
            except Exception:
                data = ''

        if isinstance(data, str):
            command = data.strip()
            if command in ('FIRE', 'LASER_ON'):
                laser_requested = True
            else:
                try:
                    data = json.loads(command)
                except Exception:
                    data = {}

        if isinstance(data, dict):
            sensor_value = data.get('laser')
            laser_requested = laser_requested or sensor_value is True or sensor_value == 1 or sensor_value in ('1', 'true', 'on')

        if laser_requested:
            [r, theta, z] = _get_coords_from_id(id) or (None, None, None)
            self.turret.spawn(self.turret.point_at(r, theta, z))
            self.turret.active_team = _get_team_name_from_id(id)
            print(f"Laser requested by {id}. pointing at team {self.turret.active_team} at coordinates (r={r}, theta={theta}, z={z})")

    async def _rx_loop(self):
        """Poll the broker forever with auto-reconnect and keepalive."""
        ticks_since_ping = 0
        while True:
            try:
                if not self.connected:
                    self.connect()
                    ticks_since_ping = 0

                self.client.check_msg()
                ticks_since_ping += 1

                # The receive loop sleeps 100 ms; ping every 10 seconds.
                if ticks_since_ping >= MQTT_PING_INTERVAL_TICKS:
                    self.client.ping()
                    ticks_since_ping = 0

            except Exception as e:
                print(f"MQTT connection lost ({e}), reconnecting...")
                self.connected = False
                try:
                    self.client.disconnect()
                except Exception:
                    pass

            await asyncio.sleep_ms(100)

    # --- outgoing ------------------------------------------------------------

    def publish_telemetry(self):
        """Send one telemetry packet on the sensor topic."""
        if not self.connected:
            return

        try:
            telemetry = self.turret.telemetry()
            self.client.publish(config.TOPIC_SENSOR, json.dumps(telemetry))
        except Exception as e:
            print('Error publishing telemetry:', e)

    def publish_targets(self, targets, origin_r, origin_theta):
        if not self.connected:
            return

        try:
            payload = {
                'targets': targets,
                'target_origin': {'r': origin_r, 'theta': origin_theta},
            }
            self.client.publish(config.TOPIC_SENSOR, json.dumps(payload), retain=True)
            print('Published %d target markers to %s' % (len(targets), config.TOPIC_SENSOR))
        except Exception as e:
            print('Error publishing targets:', e)

    async def _tx_loop(self):
        """Publish telemetry every PUBLISH_MS forever."""
        while True:
            self.publish_telemetry()
            await asyncio.sleep_ms(PUBLISH_MS)

    # --- entry point ---------------------------------------------------------

    def start(self):
        """Launch both loops as tasks.  Returns immediately."""
        asyncio.create_task(self._rx_loop())
        asyncio.create_task(self._tx_loop())

def parse_names():
    try:
        with open('ids.json', 'r') as f:
            data = json.load(f)
        teams = data.get('teams')
        if isinstance(teams, list):
            names = []
            for team in teams:
                if not isinstance(team, dict):
                    continue
                mqtt_id = team.get('mqtt_id')
                if (isinstance(mqtt_id, str) and mqtt_id and
                        mqtt_id != config.TERPMAIL_USERNAME and mqtt_id not in names):
                    names.append(mqtt_id)
            return names
        ids = data.get('ids', [])
        return ids if isinstance(ids, list) else []
    except Exception as e:
        print('Error reading ids.json:', e)
        return []

def load_team_mapping(position_data):
    """Return only unique MQTT IDs mapped to exact keys in positions.json."""
    try:
        with open('ids.json', 'r') as f:
            data = json.load(f)
    except Exception as e:
        print('Error reading team mappings:', e)
        return {}

    if not isinstance(data, dict):
        print('Invalid team mapping file.')
        return {}

    teams = data.get('teams')
    positions = position_data.get('turrets')
    if not isinstance(teams, list) or not isinstance(positions, dict):
        print('Invalid team mapping or positions data.')
        return {}

    id_counts = {}
    team_counts = {}
    for team in teams:
        if not isinstance(team, dict):
            continue
        mqtt_id = team.get('mqtt_id')
        team_name = team.get('team_name')
        if isinstance(mqtt_id, str) and mqtt_id:
            id_counts[mqtt_id] = id_counts.get(mqtt_id, 0) + 1
        if isinstance(team_name, str) and team_name:
            team_counts[team_name] = team_counts.get(team_name, 0) + 1

    mapping = {}
    for team in teams:
        if not isinstance(team, dict):
            continue
        mqtt_id = team.get('mqtt_id')
        team_name = team.get('team_name')
        if not isinstance(mqtt_id, str) or not mqtt_id:
            print('Skipping mapping without a valid mqtt_id.')
            continue
        if id_counts.get(mqtt_id) != 1:
            print('Skipping duplicate MQTT ID:', mqtt_id)
            continue
        if not isinstance(team_name, str) or not team_name:
            print('No team name mapped for:', mqtt_id)
            continue
        if team_counts.get(team_name) != 1:
            print('Skipping duplicate team name:', team_name)
            continue
        if team_name not in positions:
            print('Team name not found in positions.json:', team_name)
            continue
        mapping[mqtt_id] = team_name

    return mapping

hacked_comms = {}

async def main():
    Stepper.reset()
    s = Shifter(data=5, latch=6, clock=7)
    az = Stepper(s, reverse=True)   # bits 0-3; reversed so +az turns RIGHT
    alt = Stepper(s)            # bits 4-7
    az.zero()
    alt.zero()

    turret = Turret(az, alt, 1.4, LASER_PIN)
    turret.goto(0, 0)

    wifi.connect()

    comms = Comms(turret)
    comms.start()

    while True:
        await asyncio.sleep(1)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    finally:
        Stepper.stop()
        asyncio.new_event_loop()
