# =============================================================================
# ENME 441 - Lab 8: Coordinated two-axis motion
#
# This file is stepper_async_timer_shifter.py with added content for Lab 8.
# Everything not marked YOUR CODE HERE is working code -- read it before you
# start, especially _tick() and _arm() to understand what it does, but do not 
# edit it! Do not change any function or method name.
#
# Your only edits should be in the new _move_group() method.
#
# =============================================================================

import time
import asyncio
import micropython
from machine import Timer, disable_irq, enable_irq

micropython.alloc_emergency_exception_buf(100)


class Stepper:

    # --- Class attributes ----------------------------------------------------

    SEQ = [0b0011, 0b0110, 0b1100, 0b1001]
    _NSEQ = 4

    STEPS_PER_REV = 2048
    STEP_FREQ = 200 # natively 833
    INVERT = False
    _OFF = 0b1111 if INVERT else 0
    HOLD_TICKS = 10

    _shifter = None
    _word = 0
    _num_bits = 0
    _count = 0
    _timer = None
    _motors = []

    def __init__(self, shifter, reverse=False):
        self.offset = 4 * Stepper._count
        self.mask = 0b1111 << self.offset
        Stepper._count += 1
        Stepper._num_bits = ((Stepper._count * 4 + 7) // 8) * 8
        Stepper._shifter = shifter

        # reverse=True steps the coil sequence backwards, so this motor turns
        # the other way for the same positive angle.
        self._seq = [Stepper.SEQ[-i % Stepper._NSEQ] for i in range(Stepper._NSEQ)] if reverse else Stepper.SEQ
        self._phase = 0
        self._position = 0
        self._remaining = 0
        self._dir = 1

        # DSG heat management
        self._hold = 0
        self._release_req = False
        self.release_when_idle = True

        # =====================================================================
        # Lab 8: NEW DDA STATE ATTRIBUTES -- DO NOT EDIT
        # This motor steps on _num of the next _den ticks.  _err is the
        # accumulator.  All three are ints, and only the callback
        # writes _err.
        # =====================================================================
        self._num = 0
        self._den = 1     # never 0 since the callback divides its time by _den
        self._err = 0
        # =====================================================================
        # END NEW CODE BLOCK
        # =====================================================================

        self._done = asyncio.ThreadSafeFlag()
        self._lock = asyncio.Lock()

        Stepper._motors.append(self)

        self.release()
        Stepper.start()

    # --- Class-level setup and teardown --------------------------------------

    @classmethod
    def reset(cls):
        cls.stop()
        cls._word = 0
        cls._num_bits = 0
        cls._count = 0
        cls._motors = []
        cls._shifter = None

    @classmethod
    def start(cls, freq=None, timer_id=0):
        if cls._timer is not None:
            return
        cls._timer = Timer(timer_id)
        cls._timer.init(mode=Timer.PERIODIC,
                        freq=freq or cls.STEP_FREQ,
                        callback=cls._tick)

    @classmethod
    def stop(cls):
        if cls._timer is not None:
            cls._timer.deinit()
            cls._timer = None
        for m in cls._motors:
            m.release()

    # --- The timer callback --------------------------------------------------

    @staticmethod
    def _tick(t):
        """
        Timer callback -- runs at STEP_FREQ Hz, forever.

        Unchanged in structure from the starting code: accumulate every moving
        motor's coil pattern into ONE word, then clock the chain out once.  The
        only difference is that _advance() may now decline to move, so the word
        can come back unchanged and the shift can be skipped.
        """
        word = Stepper._word

        # for m in Stepper._motors:
        #     if m._remaining:
        #         word = m._advance(word)

        # DSG Updated heat management
        for m in Stepper._motors:
            if m._release_req:
                m._release_req = False
                m._hold = 0
                word = (word & ~m.mask) | (Stepper._OFF << m.offset)
            elif m._remaining:
                word = m._advance(word)
            elif m._hold:
                m._hold -= 1
                if not m._hold and m.release_when_idle:
                    word = (word & ~m.mask) | (Stepper._OFF << m.offset)

        # A motor that steps always changes its nibble (no two adjacent SEQ
        # entries are equal), so an unchanged word means nothing moved and the
        # ~300 us shift can be skipped.
        if word != Stepper._word:
            Stepper._word = word
            Stepper._shifter.shift(word, Stepper._num_bits)

    def _advance(self, word):
        """
        Advance this motor one half-step and return the updated chain word --
        but only on the ticks this motor is due for one.

        Called only from _tick, and deliberately allocation-free.
        """
        s = self._seq[self._phase]
        if Stepper.INVERT:
            s = ~s & 0b1111
        word = (word & ~self.mask) | (s << self.offset)

        # =====================================================================
        # Lab 8: NEW DDA GATE CODE - DO NOT EDIT
        # Add this motor's step count to the accumulator once per tick.  Over
        # _den ticks the accumulator crosses _den exactly _num times, and the
        # crossings are as evenly spaced as integers allow.  The final crossing
        # always lands on tick _den, which is what makes every axis finish
        # together.
        # =====================================================================
        self._err += self._num
        if self._err < self._den:
            return word                 # skip this tick for this motor
        self._err -= self._den
        # =====================================================================
        # END NEW CODE BLOCK
        # =====================================================================

        self._phase = (self._phase + self._dir) % Stepper._NSEQ
        s = self._seq[self._phase]
        if Stepper.INVERT:
            s = ~s & 0b1111
        word = (word & ~self.mask) | (s << self.offset)
        self._position = (self._position + self._dir) % Stepper.STEPS_PER_REV
        self._hold = Stepper.HOLD_TICKS

        self._remaining -= 1
        if not self._remaining:
            self._done.set()

        return word

    # --- Position ------------------------------------------------------------

    @property
    def angle(self):
        return self._position * 360 / Stepper.STEPS_PER_REV

    def zero(self):
        self._position = 0

    def release(self):
        self._remaining = 0
        if Stepper._timer is not None:
            self._release_req = True
            return
        
        self._hold = 0

        Stepper._word = (Stepper._word & ~self.mask) | (Stepper._OFF << self.offset)
        if Stepper._shifter is not None:
            Stepper._shifter.shift(Stepper._word, Stepper._num_bits)

    def abort(self):
        self._remaining = 0
        self.release()
        self._done.set() 

    # --- Internals -----------------------------------------------------------

    @staticmethod
    def _steps_for_delta(delta):
        """Relative move, degrees -> (step count, direction)."""
        n = int(round(abs(delta) * Stepper.STEPS_PER_REV / 360))
        return n, (1 if delta >= 0 else -1)

    def _steps_to_angle(self, new_angle):
        """
        Absolute move, degrees -> (step count, direction), shorter way around.

        Pulled out of _go_angle so the coordinated move can use exactly the
        same math.  Call it with the motor's lock held: the answer depends on
        where the shaft is right now.
        """
        target = int(round((new_angle % 360) * Stepper.STEPS_PER_REV / 360))
        target %= Stepper.STEPS_PER_REV

        delta = (target - self._position) % Stepper.STEPS_PER_REV
        if delta > Stepper.STEPS_PER_REV // 2:
            delta -= Stepper.STEPS_PER_REV

        return abs(delta), (1 if delta >= 0 else -1)

    async def _rotate(self, delta):
        async with self._lock:
            await self._arm(*Stepper._steps_for_delta(delta))

    async def _go_angle(self, new_angle):
        async with self._lock:
            await self._arm(*self._steps_to_angle(new_angle))

    async def _arm(self, num_steps, direction):
        """
        Hand `num_steps` to the timer and wait for it to work through them.
        Call with the lock held.

        A solo move is a one-axis group: _num == _den, so the DDA gate is true
        on every tick and this motor steps at the full tick rate.
        """
        if num_steps == 0:
            return

        self._done.clear()

        # =====================================================================
        # Lab 8: UPDATE DDA ATTRIBUTES
        # =====================================================================
        self._err = 0
        self._num = num_steps
        self._den = num_steps
        # =====================================================================
        # END NEW CODE BLOCK
        # =====================================================================

        # ORDER MATTERS -- _remaining arms the callback, so it is written LAST.
        self._dir = direction
        self._remaining = num_steps

        await self._done.wait()


    # =========================================================================
    # Lab 8: NEW METHOD FOR COORDINATING MOTORS -- ADD YOUR CODE HERE
    # =========================================================================
    @classmethod
    async def _move_group(cls, moves, relative):
        """
        Run one coordinated move.  `moves` is a sequence of (motor, degrees),
        interpreted as relative targets if `relative` is True.

        Work through it in this order:
          1. Take every motor's lock, in an order that cannot deadlock no
             matter what order the caller listed them in.
          2. Only now that the locks are held, convert each motor's target
             into a step count and direction.
          3. Decide how many ticks the whole move gets.
          4. Arm every axis, atomically.
          5. Wait for the move to finish, and release the locks even if
             something above raised.
        """
        # =====================================================================
        # YOUR CODE HERE
        # =====================================================================
        # Lab 8 - Ayden Leith, Daniel Gregory, Haroon Amanullah, Michael Hannah
        # Step 0
        motors = [moves[m][0] for m in range(len(moves))]
        if len(motors) != len(set(motors)): raise ValueError("duplicate motors") # Step 0
        held = []
   
        try:
            # Step 1
            for m in sorted(motors, key=lambda x: x.offset):
                await m._lock.acquire()
                held.append(m)
            
            # Step 2
            plans = [[moves[m][0], cls._steps_for_delta(moves[m][1])] if relative else [moves[m][0], moves[m][0]._steps_to_angle(moves[m][1])] for m in range(len(held))]
            
            # Step 3
            den = max([plan[1][0] for plan in plans])
            if den == 0: return
            
            # Step 4
            for motor in held: motor._done.clear()
            
            # W/o disabling irq, a mid-loop tick would give an already-armed axes a 1/833 = 1.2 ms headstart (one-tick)
            # Step 5
            state = disable_irq()
            for plan in plans: plan[0]._err = 0; plan[0]._num = plan[1][0]; plan[0]._den = den; plan[0]._dir = plan[1][1]; plan[0]._remaining = plan[1][0] 
            enable_irq(state)
            
            # Step 6
            for plan in plans:
                if plan[1][0]: await plan[0]._done.wait()
            
        finally:
            # Step 7
            for m in held:
                m._lock.release()

    # --- Public API ----------------------------------------------------------

    def rotate(self, delta):
        """Turn `delta` degrees from wherever the shaft is now."""
        return asyncio.create_task(self._rotate(delta))

    def go_angle(self, new_angle):
        """Turn to absolute angle `new_angle`, by the shortest path."""
        return asyncio.create_task(self._go_angle(new_angle))

    async def idle(self):
        await asyncio.sleep_ms(0)
        async with self._lock:
            pass

    # =========================================================================
    # Lab 8: NEW PUBLIC CLASS METHODS -- DO NOT EDIT
    # =========================================================================
    @classmethod
    def move_together(cls, *moves):
        """
        Relative coordinated move: move_together((m1, 60), (m2, -20)).
        Every axis starts and finishes on the same tick.
        """
        return asyncio.create_task(cls._move_group(moves, relative=True))

    @classmethod
    def go_together(cls, *moves):
        """
        Absolute coordinated move: go_together((az, 60), (alt, 20)).
        Each axis takes its own shortest path; all of them finish together.
        """
        return asyncio.create_task(cls._move_group(moves, relative=False))
    # =========================================================================
    # END NEW CODE BLOCK
    # =========================================================================


# =============================================================================
# Lab 8 DEMONSTRATION -- DO NOT EDIT
# =============================================================================

async def main():

    from shifter import Shifter

    Stepper.reset()
    s = Shifter(data=5, latch=6, clock=7)

    az = Stepper(s)         # bits 0-3
    alt = Stepper(s)        # bits 4-7
    az.zero()
    alt.zero()

    # Single motor commands:
    az.go_angle(180)
    alt.go_angle(180)
    await az.idle()
    await alt.idle()

    time.sleep(1)

    # Motor group:
    #az.zero()
    #alt.zero()
    await Stepper.go_together((az, 0), (alt, 0))
    time.sleep(1)

    # Motor group with motor order switched
    az.zero()
    alt.zero()
    await Stepper.go_together((alt, 0),(az, 0))

# =============================================================================
# END NEW CODE BLOCK
# =============================================================================

if __name__ == "__main__":
    try:
        asyncio.run(main())
    finally:
        Stepper.stop()
        asyncio.new_event_loop()

