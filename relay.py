import asyncio
import json
import signal
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from govee_ble_local import create_device, discover

HOST = "127.0.0.1"
PORT = 8181
VM_IP = "127.0.0.1"
SKU = "H618A"
SEGMENTS = 15
MIN_KELVIN, MAX_KELVIN = 2000, 9000
WARM_EVERY = 15.0
MAX_BODY = 4096

cached = None
device = None
last_used = -WARM_EVERY
loop = None
ble_lock = None


async def drop():
    global device
    if device is not None:
        old, device = device, None
        try:
            await old.stop()
        except Exception:
            pass


async def get_device(rescan=False):
    global cached, device
    if rescan:
        await drop()
        cached = None
    if cached is None:
        found = next((d for d in await discover(timeout=6.0) if d.sku == SKU), None)
        if not found:
            raise RuntimeError(f"{SKU} not found")
        cached = found
    if device is None:
        device = create_device(cached.ble_device, cached.sku, cached.advertisement)
    return device


def rgb_json(rgb):
    return None if rgb is None else dict(zip("rgb", rgb))


def state_json(state):
    segments = [rgb_json(getattr(s, "rgb", None)) for s in getattr(state, "segments", None) or []]
    color, kelvin = rgb_json(state.rgb_color), state.color_temp_kelvin
    # Setting segments leaves the last color or white of the whole strip in the library's state
    if any(segment != segments[0] for segment in segments):
        color = kelvin = None
    elif color and segments and segments[0]:
        color = segments[0]
    return {
        "on": state.is_on,
        "brightness": state.brightness,
        "color": color,
        "kelvin": kelvin,
        "segments": segments,
    }


async def perform(dev, action, data):
    if action == "warm":
        await dev.connect()
    elif action == "power":
        await (dev.turn_on() if data["on"] else dev.turn_off())
    elif action == "brightness":
        await dev.set_brightness(data["level"])
    elif action == "color":
        await dev.set_rgb((data["r"], data["g"], data["b"]))
    elif action == "color_temp":
        await dev.set_color_temp(data["kelvin"])
    elif action == "segments":
        for group in data["groups"]:
            await dev.set_segment_rgb(group["indices"], (group["r"], group["g"], group["b"]))
            if "level" in group:
                await dev.set_segment_brightness(group["indices"], group["level"])
    elif action == "state":
        return state_json(await dev.update())
    return {"ok": True}


async def run_ble(action, data):
    global last_used
    async with ble_lock:
        for attempt in range(2):
            try:
                dev = await get_device(rescan=(attempt == 1))
                result = await perform(dev, action, data)
                last_used = time.monotonic()
                return result
            except Exception:
                await drop()
                if attempt == 1:
                    raise


async def warmer():
    while True:
        if not ble_lock.locked() and time.monotonic() - last_used >= WARM_EVERY * 0.8:
            try:
                await run_ble("warm", {})
            except Exception:
                pass
        await asyncio.sleep(WARM_EVERY)


def is_int(value, low, high):
    return type(value) is int and low <= value <= high


def is_color(data):
    return all(is_int(data.get(c), 0, 255) for c in "rgb")


def is_group(group):
    if not isinstance(group, dict) or not is_color(group):
        return False
    indices = group.get("indices")
    return (
        isinstance(indices, list)
        and 0 < len(indices) <= SEGMENTS
        and all(is_int(i, 0, SEGMENTS - 1) for i in indices)
        and ("level" not in group or is_int(group["level"], 0, 100))
    )


def is_groups(groups):
    return isinstance(groups, list) and 0 < len(groups) <= SEGMENTS and all(map(is_group, groups))


VALID = {
    "power": lambda data: type(data.get("on")) is bool,
    "brightness": lambda data: is_int(data.get("level"), 0, 100),
    "color": is_color,
    "color_temp": lambda data: is_int(data.get("kelvin"), MIN_KELVIN, MAX_KELVIN),
    "segments": lambda data: is_groups(data.get("groups")),
}


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def verify_request(self, request, client_address):
        return client_address[0] == VM_IP


class Handler(BaseHTTPRequestHandler):
    timeout = 5

    def log_message(self, *args):
        pass

    def _send(self, code, payload):
        body = json.dumps(payload).encode()
        self.close_connection = True
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except OSError:
            pass

    def _run(self, action, data):
        future = asyncio.run_coroutine_threadsafe(run_ble(action, data), loop)
        try:
            self._send(200, future.result(timeout=30))
        except Exception as err:
            # Otherwise it could still change the light after the caller was told that it failed
            future.cancel()
            print(f"{action} failed: {err!r}", flush=True)
            self._send(502, {"error": f"Bluetooth failed ({type(err).__name__})"})

    def do_GET(self):
        if self.path == "/state":
            return self._run("state", {})
        if self.path != "/status":
            return self._send(404, {"error": "not found"})
        self._send(200, {
            "ok": device is not None,
            "sku": SKU,
            "address": cached.ble_device.address if cached else None,
            "capabilities": sorted(VALID),
        })

    def do_POST(self):
        action = self.path.lstrip("/")
        if action not in VALID:
            return self._send(404, {"error": "not found"})
        if self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower() != "application/json":
            return self._send(415, {"error": "json required"})
        raw_len = self.headers.get("Content-Length", "").strip()
        if not (raw_len.isascii() and raw_len.isdigit()) or not (0 < int(raw_len) <= MAX_BODY):
            return self._send(400, {"error": "bad content-length"})
        try:
            data = json.loads(self.rfile.read(int(raw_len)))
        except (ValueError, UnicodeDecodeError):
            return self._send(400, {"error": "invalid json"})
        if not isinstance(data, dict):
            return self._send(400, {"error": "expected object"})
        if not VALID[action](data):
            return self._send(400, {"error": "invalid payload"})
        self._run(action, data)


async def main():
    global loop, ble_lock
    loop = asyncio.get_running_loop()
    ble_lock = asyncio.Lock()
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)

    server = Server((HOST, PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    task = asyncio.create_task(warmer())
    print(f"Listening on {HOST}:{PORT}", flush=True)

    await stop.wait()
    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass
    server.shutdown()
    server.server_close()
    await drop()


if __name__ == "__main__":
    asyncio.run(main())
