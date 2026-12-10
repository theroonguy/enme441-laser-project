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

from machine import Pin, I2C
from umqtt.simple import MQTTClient

import config
import wifi
from shifter import Shifter
from lab8 import Stepper

# Magnetic Encoders
i2c = I2C(0, scl=Pin(9), sda=Pin(8), freq=400000)
AS5600_ADDR = 0x36
MT6701_ADDR = 0x06
MT6701_ENABLED = False

az_offset = 0.0
alt_offset = 0.0

MQTT_KEEPALIVE_SECONDS = 30
MQTT_PING_INTERVAL_TICKS = 100

def zero_az_offset():
    global az_offset
    az_offset = get_az_angle()

def zero_alt_offset():
    global alt_offset
    alt_offset = get_alt_angle()

def get_az_angle():
    data = i2c.readfrom_mem(MT6701_ADDR, 0x03, 2)
    raw_14bit = (data[0] << 6) | (data[1] >> 2)
    return (raw_14bit / 16384.0) * 360.0 - az_offset

def get_alt_angle():
    data = i2c.readfrom_mem(AS5600_ADDR, 0x0E, 2)
    raw_angle = ((data[0] << 8) | data[1]) & 0x0FFF  # Mask to 12 bits
    return (raw_angle / 4096.0) * 360.0 - alt_offset

LASER_PIN = 20           # onboard LED, active LOW -- stands in for the laser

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
        self.message = ''
        self._task = None               # the move or shot in flight
        self.notify = None              # set by Comms; call to push telemetry

    # --- laser ---------------------------------------------------------------

    def laser_on(self):
        self.laser.value(1)

    def laser_off(self):
        self.laser.value(0)

    async def fire(self, seconds):
        """Laser on for exactly `seconds`, then off."""
        self.laser_on()
        self.firing = True
        try:
            await asyncio.sleep(seconds)
        finally:
            self.laser_off()
            self.firing = False

    # --- motion --------------------------------------------------------------

    async def goto(self, az=None, alt=None):
        """Absolute move.  Both axes must arrive together."""
        await Stepper.go_together((self.az, float(az)), (self.alt, float(alt)))
        return

    async def jog(self, axis, deg):
        """Relative move, degrees."""
        if axis == 'az':
            await self.az.rotate(deg)
        elif axis == 'alt':
            await self.alt.rotate(-deg)
        
        return

    async def step(self, axis, steps):
        """Relative move, raw half-steps."""
        dir = 1 if steps > 0 else -1

        if axis == 'az':
            await self.az._arm(abs(steps), dir)
        elif axis == 'alt':
            await self.alt._arm(abs(steps), dir)

        return

    async def zero(self, axis=None):
        """Current position becomes 0 deg, for one axis or both."""
        if axis == 'az':
            await self.az.zero()
        elif axis == 'alt':
            await self.alt.zero()
        else:
            await Stepper.go_together((self.az, 0), (self.alt, 0))

        return

    def release(self):
        self.az.release()
        self.alt.release()

    def stop(self):
        """Abort everything.  Laser off first."""
        self.laser_off()
        Stepper.stop()
        self.release()

    async def point_at(self, r, theta_e, z):
        a = math.sqrt(
            2*(r**2)-2*(r**2)*math.cos(theta_e-self.theta_u)
        )
        alpha = math.asin(
            r*(math.sin(theta_e-self.theta_u) / a)
        )
        beta = math.atan(z/a)

        await self.goto(math.degrees(alpha), -math.degrees(beta))

    # --- state ---------------------------------------------------------------

    def telemetry(self):
        """Return a dict describing the current state."""
        telemetry = {
            'az': self.az.angle,
            'alt': self.alt.angle,
            'alt_enc': get_alt_angle(),
            'alt_offset': alt_offset,
            'laser': not self.laser.value(),
            'in_progress': self.az._lock.locked() or self.alt._lock.locked() or self.firing,
            'pending_message': self.message,
            'uptime': time.ticks_ms(),
        }
        if MT6701_ENABLED:
            telemetry['az_enc'] = get_az_angle()
            telemetry['az_offset'] = az_offset
        return telemetry


class Comms:
    """HiveMQ <-> Turret."""

    def __init__(self, turret):
        self.turret = turret
        self.client = None
        self.connected = False

        turret.notify = self.publish_telemetry

        self.dispatch = {
            'GOTO': lambda d: asyncio.create_task(self.turret.goto(d.get('az'), d.get('alt'))),
            'JOG': lambda d: asyncio.create_task(self.turret.jog(d.get('axis'), d.get('deg'))),
            'STEP': lambda d: asyncio.create_task(self.turret.step(d.get('axis'), d.get('steps'))),
            'ZERO': lambda d: asyncio.create_task(self.turret.zero(d.get('axis'))),
            'ZERO_ALT_OFFSET': lambda d: zero_alt_offset(),
            'FIRE': lambda d: asyncio.create_task(self.turret.fire(d.get('seconds'))),
            'STOP': lambda d: self.turret.stop(),
            'LASER_ON': lambda d: self.turret.laser_on(),
            'LASER_OFF': lambda d: self.turret.laser_off(),
            'STATUS': lambda d: self.publish_telemetry(),
            'POINT_AT': lambda d: asyncio.create_task(self.turret.point_at(d.get('r'), d.get('theta_e'), d.get('z'))),
        }
        if MT6701_ENABLED:
            self.dispatch['ZERO_AZ_OFFSET'] = lambda d: zero_az_offset()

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

        # asyncio.create_task(self.connect_to_others())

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

    # --- incoming ------------------------------------------------------------

    def _on_message(self, topic, msg):
        """umqtt callback.  Runs inside check_msg(), so keep it short."""
        # print(f'Received on {topic}: {msg}')
        name = str(topic).split("/")[1]
        print(f"Message from {name}: {msg}")

        if name != config.TERPMAIL_USERNAME:
            hacked_comms[name] += 1
            print(f"Messages from {name}: {hacked_comms[name]}")
            return

        try:
            data = json.loads(msg)
            handler = self.dispatch.get(data.get('cmd', ''))

            if handler:
                handler(data)
                self.turret.message = data.get('cmd', '')
                self.publish_telemetry()
            else:
                print(f'Unknown command: {data.get("cmd", "")}')
        except Exception as e:
            print('Error parsing message:', e)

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

            except OSError as e:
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

    async def _tx_loop(self):
        """Publish telemetry every PUBLISH_MS forever."""
        while True:
            self.publish_telemetry()
            await asyncio.sleep_ms(PUBLISH_MS)

    # --- entry point ---------------------------------------------------------

    def start(self):
        """Launch both loops as tasks.  Returns immediately."""
        self.connect()
        asyncio.create_task(self._rx_loop())
        asyncio.create_task(self._tx_loop())

def parse_names():
    try:
        with open('ids.json', 'r') as f:
            data = json.load(f)
            return data.get('ids', [])
    except Exception as e:
        print('Error reading ids.json:', e)
        return []

hacked_comms = {}

async def main():
    wifi.connect()

    Stepper.reset()
    s = Shifter(data=5, latch=6, clock=7)
    az = Stepper(s)             # bits 0-3
    alt = Stepper(s)            # bits 4-7
    az.zero()
    alt.zero()

    turret = Turret(az, alt, 1.4, LASER_PIN)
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
